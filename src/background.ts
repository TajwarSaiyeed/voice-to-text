import { getDecryptedApiKey } from './crypto';
import {
  PROVIDER_LABELS,
  PROVIDERS,
  TRANSCRIBE_PORT,
  getSettings,
  isRecord,
  isRuntimeMessage,
  isTranscribeRequest,
  type Provider,
  type TranscribePortMessage,
  type Settings,
  type SimpleResponse,
  type TranscribeResponse,
} from './messages';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

// Naming the scripts matters: with a vaguer prompt, gemini-3.5-flash-lite returned
// Bangla speech in Latin letters in about one run out of four.
function buildSystemInstruction({ translateTo, mode }: Pick<Settings, 'translateTo' | 'mode'>): string {
  const lines = [
    'You are a speech-to-text transcriber. Write down exactly what is said in the audio.',
    '- Detect the spoken language(s) yourself.',
    '- Write each language in its own native writing system, the way native speakers write it: Bengali script for Bangla (বাংলা), Devanagari for Hindi, Arabic script for Arabic and Urdu, Cyrillic for Russian, and so on.',
    '- Never romanize or transliterate into Latin letters. Use Latin letters only for languages normally written in Latin script, or for words actually spoken in such a language (for example English words inside Bangla speech).',
    '- Never translate the transcript.',
    '- Output only the transcript, with no preamble or labels. If there is no speech, output [No speech detected].',
  ];

  const targetLanguage = translateTo.trim();
  if (targetLanguage) {
    lines.push(
      `After the transcript, output a single line containing only \`---\`, followed by a faithful translation of the transcript into ${targetLanguage}.`
    );
  }

  if (mode === 'summary') {
    const summaryLang = targetLanguage || 'the primary language of the audio';
    lines.push(
      `At the very end, add a blank line followed by \`Summary:\` and a concise 1 to 3 sentence summary in ${summaryLang}.`
    );
  }

  return lines.join('\n');
}

function normalizeMimeType(mimeType: string): string {
  const base = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return base || 'audio/ogg';
}

const OPENROUTER_FORMATS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
};

function openRouterFormat(mimeType: string): string {
  return OPENROUTER_FORMATS[normalizeMimeType(mimeType)] ?? 'ogg';
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const json: unknown = await response.json();
    if (isRecord(json) && isRecord(json.error) && typeof json.error.message === 'string') {
      return json.error.message;
    }
    return '';
  } catch {
    return '';
  }
}

function formatApiError(provider: Provider, status: number, apiMsg: string): string {
  const name = PROVIDER_LABELS[provider];
  if (status === 401 || status === 403) {
    return `Invalid or unauthorized ${name} API key. Check your key in extension settings.`;
  }
  if (status === 400) {
    const lower = apiMsg.toLowerCase();
    if (lower.includes('api key') || lower.includes('permission') || lower.includes('unregistered')) {
      return `Invalid or unauthorized ${name} API key. Check your key in extension settings.`;
    }
    return apiMsg ? `${name} request error (400): ${apiMsg}` : `Invalid ${name} request (400).`;
  }
  if (status === 402) {
    // OpenRouter refuses audio input, even to :free models, unless the account holds
    // a minimum credit balance.
    return provider === 'openrouter'
      ? `OpenRouter needs credits on your account for audio, even with free models. Add credits at openrouter.ai/settings/credits.${apiMsg ? ` (${apiMsg})` : ''}`
      : apiMsg || `${name} says this request needs billing or credits.`;
  }
  if (status === 404) {
    if (apiMsg.toLowerCase().includes('audio')) {
      return `This ${name} model does not accept audio. Pick a model with audio input in extension settings.`;
    }
    return `${name} model not found. Check the model name in extension settings.`;
  }
  if (status === 429) {
    return provider === 'openrouter'
      ? 'OpenRouter rate limit reached. Free models allow a limited number of requests per minute and per day.'
      : 'Gemini API quota or rate limit exceeded. Wait a moment or check your quota in Google AI Studio.';
  }
  if (status === 502 || status === 503) {
    return `${name} is overloaded right now. Try again in a minute, or pick another model in settings.`;
  }
  return apiMsg ? `${name} API error (${status}): ${apiMsg}` : `${name} API error (${status}).`;
}

const GEMINI_LITE_MODEL = 'gemini-flash-lite-latest';
const GEMINI_FULL_MODEL = 'gemini-flash-latest';
const RETRY_DELAYS_MS = [1000, 3000];

// 503 means the model is overloaded and 429 can be a per-model free tier limit,
// so retry briefly before giving up.
function isTransient(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const REQUEST_TIMEOUT_MS = 60_000;

type Report = (status: string) => void;

interface Audio {
  audioBase64: string;
  mimeType: string;
}

async function postWithRetry(
  send: () => Promise<Response>,
  model: string,
  report: Report
): Promise<Response> {
  report(`Sending to ${model}...`);
  let response = await send();
  for (const [i, ms] of RETRY_DELAYS_MS.entries()) {
    if (!isTransient(response.status)) return response;
    report(`${model} is busy, retrying (${i + 1}/${RETRY_DELAYS_MS.length})...`);
    await delay(ms);
    response = await send();
  }
  return response;
}

function geminiRequest(apiKey: string, model: string, body: string): Promise<Response> {
  return fetch(`${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function openRouterHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'X-Title': 'Voice to Text for WhatsApp',
  };
}

async function requestWithErrors(
  provider: Provider,
  run: () => Promise<Response>
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const name = PROVIDER_LABELS[provider];
  let response: Response;
  try {
    response = await run();
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return { ok: false, error: `${name} did not answer within 60 seconds. Try again.` };
    }
    console.error(`Network error calling ${name}:`, err);
    return { ok: false, error: `Network error contacting ${name}. Check your internet connection.` };
  }

  if (!response.ok) {
    const apiMsg = await parseErrorMessage(response);
    return { ok: false, error: formatApiError(provider, response.status, apiMsg) };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!isRecord(data)) {
    return { ok: false, error: `Received an invalid response from ${name}.` };
  }
  return { ok: true, data };
}

async function transcribeWithGemini(
  apiKey: string,
  settings: Settings,
  audio: Audio,
  report: Report
): Promise<TranscribeResponse> {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: buildSystemInstruction(settings) }] },
    contents: [
      {
        parts: [
          { inline_data: { mime_type: normalizeMimeType(audio.mimeType), data: audio.audioBase64 } },
          { text: 'Transcribe this audio.' },
        ],
      },
    ],
  });

  const result = await requestWithErrors('gemini', async () => {
    const model = settings.model;
    const response = await postWithRetry(() => geminiRequest(apiKey, model, body), model, report);
    if (!isTransient(response.status)) return response;
    const fallback = model === GEMINI_LITE_MODEL ? GEMINI_FULL_MODEL : GEMINI_LITE_MODEL;
    report(`${model} is busy, trying ${fallback}...`);
    return geminiRequest(apiKey, fallback, body);
  });
  if (!result.ok) return result;
  const { data } = result;

  const blockReason =
    isRecord(data.promptFeedback) && typeof data.promptFeedback.blockReason === 'string'
      ? data.promptFeedback.blockReason
      : '';
  if (blockReason) {
    return {
      ok: false,
      error: `Transcription was blocked by Gemini safety filters (${blockReason}).`,
    };
  }

  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const candidate = candidates[0];
  if (!isRecord(candidate)) {
    return { ok: false, error: 'Gemini returned an empty response.' };
  }

  const parts =
    isRecord(candidate.content) && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
      : [];
  const text = parts
    .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();

  if (!text) {
    const finishReason =
      typeof candidate.finishReason === 'string' ? candidate.finishReason : '';
    if (finishReason && finishReason !== 'STOP') {
      return { ok: false, error: `Transcription stopped without output (${finishReason}).` };
    }
    return { ok: false, error: 'Gemini returned an empty transcript.' };
  }

  return { ok: true, text };
}

async function transcribeWithOpenRouter(
  apiKey: string,
  settings: Settings,
  audio: Audio,
  report: Report
): Promise<TranscribeResponse> {
  const model = settings.openRouterModel;
  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: buildSystemInstruction(settings) },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Transcribe this audio.' },
          {
            type: 'input_audio',
            input_audio: { data: audio.audioBase64, format: openRouterFormat(audio.mimeType) },
          },
        ],
      },
    ],
    // Reasoning models such as the free Nemotron Omni would otherwise return their
    // thinking alongside the transcript.
    reasoning: { exclude: true },
  });

  const result = await requestWithErrors('openrouter', () =>
    postWithRetry(
      () =>
        fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: openRouterHeaders(apiKey),
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      model,
      report
    )
  );
  if (!result.ok) return result;
  const { data } = result;

  if (isRecord(data.error) && typeof data.error.message === 'string') {
    return { ok: false, error: `OpenRouter error: ${data.error.message}` };
  }

  const choices = Array.isArray(data.choices) ? data.choices : [];
  const choice = choices[0];
  if (!isRecord(choice)) {
    return { ok: false, error: 'OpenRouter returned an empty response.' };
  }

  const content = isRecord(choice.message) ? choice.message.content : undefined;
  const text = (
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
            .join('')
        : ''
  ).trim();

  if (!text) {
    const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
    if (finishReason && finishReason !== 'stop') {
      return { ok: false, error: `Transcription stopped without output (${finishReason}).` };
    }
    return { ok: false, error: 'OpenRouter returned an empty transcript.' };
  }

  return { ok: true, text };
}

async function loadApiKey(provider: Provider): Promise<{ key: string | null; error?: string }> {
  try {
    return { key: await getDecryptedApiKey(provider) };
  } catch (err: unknown) {
    console.error(`Failed to decrypt ${provider} API key:`, err);
    return { key: null, error: errorMessage(err, 'Could not decrypt saved API key.') };
  }
}

// Try the chosen provider first and, if it fails and the other one has a key saved,
// try that one before giving up.
async function transcribeAudio(audio: Audio, report: Report): Promise<TranscribeResponse> {
  if (!audio.audioBase64) {
    return { ok: false, error: 'No audio data received.' };
  }

  const settings = await getSettings();
  const order = [settings.provider, ...PROVIDERS.filter((p) => p !== settings.provider)];
  const errors: string[] = [];

  for (const provider of order) {
    const { key, error } = await loadApiKey(provider);
    if (error) errors.push(error);
    if (!key) continue;

    if (errors.length > 0) report(`Trying ${PROVIDER_LABELS[provider]}...`);
    const result =
      provider === 'gemini'
        ? await transcribeWithGemini(key, settings, audio, report)
        : await transcribeWithOpenRouter(key, settings, audio, report);
    if (result.ok) return result;
    errors.push(result.error);
  }

  if (errors.length === 0) {
    return {
      ok: false,
      error: 'No API key saved. Open extension settings to add a Gemini or OpenRouter key.',
      code: 'MISSING_KEY',
    };
  }
  return { ok: false, error: errors.join('\n') };
}

async function testApiKey(provider: Provider, providedKey?: string): Promise<SimpleResponse> {
  let apiKey = providedKey?.trim() ?? '';
  if (!apiKey) {
    try {
      apiKey = (await getDecryptedApiKey(provider)) ?? '';
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err, 'Could not decrypt saved API key.') };
    }
  }

  if (!apiKey) {
    return { ok: false, error: 'Enter an API key or save one first.' };
  }

  const name = PROVIDER_LABELS[provider];
  let response: Response;
  try {
    response =
      provider === 'gemini'
        ? await fetch(`${GEMINI_BASE_URL}/models`, { headers: { 'x-goog-api-key': apiKey } })
        : await fetch(`${OPENROUTER_BASE_URL}/key`, { headers: openRouterHeaders(apiKey) });
  } catch (err: unknown) {
    console.error(`Network error testing ${name} API key:`, err);
    return { ok: false, error: `Network error contacting ${name}.` };
  }

  if (!response.ok) {
    const apiMsg = await parseErrorMessage(response);
    return { ok: false, error: formatApiError(provider, response.status, apiMsg) };
  }

  return { ok: true };
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !isRuntimeMessage(message)) {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'TEST_API_KEY':
          sendResponse(await testApiKey(message.provider, message.apiKey));
          break;
        case 'OPEN_OPTIONS':
          await chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
      }
    } catch (err: unknown) {
      console.error('Unhandled background message error:', err);
      sendResponse({ ok: false, error: 'Unexpected extension error.' });
    }
  })();

  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== TRANSCRIBE_PORT || port.sender?.id !== chrome.runtime.id) return;

  let open = true;
  port.onDisconnect.addListener(() => {
    open = false;
  });
  const send = (msg: TranscribePortMessage): void => {
    if (open) port.postMessage(msg);
  };

  port.onMessage.addListener((message: unknown) => {
    if (!isTranscribeRequest(message)) return;
    void transcribeAudio(message, (status) => send({ type: 'PROGRESS', status }))
      .catch((err: unknown): TranscribeResponse => {
        console.error('Transcription failed:', err);
        return { ok: false, error: 'Unexpected extension error.' };
      })
      .then((result) => send({ type: 'RESULT', result }));
  });
});
