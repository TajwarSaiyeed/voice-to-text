import { getDecryptedApiKey } from './crypto';
import {
  TRANSCRIBE_PORT,
  getSettings,
  isRecord,
  isRuntimeMessage,
  isTranscribeRequest,
  type TranscribePortMessage,
  type Settings,
  type SimpleResponse,
  type TranscribeResponse,
} from './messages';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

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

function formatApiError(status: number, apiMsg: string): string {
  if (status === 400 || status === 403) {
    const lower = apiMsg.toLowerCase();
    if (
      status === 403 ||
      lower.includes('api key') ||
      lower.includes('permission') ||
      lower.includes('unregistered')
    ) {
      return 'Invalid or unauthorized Gemini API key. Check your key in extension settings.';
    }
    return apiMsg ? `Request error (${status}): ${apiMsg}` : `Invalid request (${status}).`;
  }
  if (status === 404) {
    return 'Gemini model not found. Check the model name in extension settings.';
  }
  if (status === 429) {
    return 'Gemini API quota or rate limit exceeded. Wait a moment or check your quota in Google AI Studio.';
  }
  if (status === 503) {
    return 'Gemini is overloaded right now. Try again in a minute, or pick another model in settings.';
  }
  return apiMsg ? `Gemini API error (${status}): ${apiMsg}` : `Gemini API error (${status}).`;
}

const LITE_MODEL = 'gemini-flash-lite-latest';
const FULL_MODEL = 'gemini-flash-latest';
const RETRY_DELAYS_MS = [1000, 3000];

// 503 means the model is overloaded on Google's side and 429 can be a per-model free
// tier limit, so retry briefly and then try another model before giving up.
function isTransient(status: number): boolean {
  return status === 429 || status === 500 || status === 503;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const REQUEST_TIMEOUT_MS = 60_000;

type Report = (status: string) => void;

function generate(apiKey: string, model: string, body: string): Promise<Response> {
  return fetch(`${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function generateWithFallback(
  apiKey: string,
  model: string,
  body: string,
  report: Report
): Promise<Response> {
  report(`Sending to ${model}...`);
  let response = await generate(apiKey, model, body);
  for (const [i, ms] of RETRY_DELAYS_MS.entries()) {
    if (!isTransient(response.status)) return response;
    report(`${model} is busy, retrying (${i + 1}/${RETRY_DELAYS_MS.length})...`);
    await delay(ms);
    response = await generate(apiKey, model, body);
  }
  if (isTransient(response.status)) {
    const fallback = model === LITE_MODEL ? FULL_MODEL : LITE_MODEL;
    report(`${model} is busy, trying ${fallback}...`);
    return generate(apiKey, fallback, body);
  }
  return response;
}

async function transcribeAudio(
  { audioBase64, mimeType }: { audioBase64: string; mimeType: string },
  report: Report
): Promise<TranscribeResponse> {
  if (!audioBase64) {
    return { ok: false, error: 'No audio data received.' };
  }

  let apiKey: string | null;
  try {
    apiKey = await getDecryptedApiKey();
  } catch (err: unknown) {
    console.error('Failed to decrypt API key:', err);
    return {
      ok: false,
      error: errorMessage(err, 'Could not decrypt saved API key.'),
      code: 'MISSING_KEY',
    };
  }

  if (!apiKey) {
    return {
      ok: false,
      error: 'No Gemini API key saved. Open extension settings to add your key.',
      code: 'MISSING_KEY',
    };
  }

  const settings = await getSettings();

  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: buildSystemInstruction(settings) }] },
    contents: [
      {
        parts: [
          { inline_data: { mime_type: normalizeMimeType(mimeType), data: audioBase64 } },
          { text: 'Transcribe this audio.' },
        ],
      },
    ],
  });

  let response: Response;
  try {
    response = await generateWithFallback(apiKey, settings.model, body, report);
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return { ok: false, error: 'Gemini did not answer within 60 seconds. Try again.' };
    }
    console.error('Network error calling Gemini:', err);
    return {
      ok: false,
      error: 'Network error contacting Gemini API. Check your internet connection.',
    };
  }

  if (!response.ok) {
    const apiMsg = await parseErrorMessage(response);
    return { ok: false, error: formatApiError(response.status, apiMsg) };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, error: 'Received an invalid response from Gemini API.' };
  }

  if (!isRecord(data)) {
    return { ok: false, error: 'Received an invalid response from Gemini API.' };
  }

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

async function testApiKey(providedKey?: string): Promise<SimpleResponse> {
  let apiKey = providedKey?.trim() ?? '';
  if (!apiKey) {
    try {
      apiKey = (await getDecryptedApiKey()) ?? '';
    } catch (err: unknown) {
      return { ok: false, error: errorMessage(err, 'Could not decrypt saved API key.') };
    }
  }

  if (!apiKey) {
    return { ok: false, error: 'Enter an API key or save one first.' };
  }

  let response: Response;
  try {
    response = await fetch(`${GEMINI_BASE_URL}/models`, {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey,
      },
    });
  } catch (err: unknown) {
    console.error('Network error testing Gemini API key:', err);
    return { ok: false, error: 'Network error contacting Gemini API.' };
  }

  if (!response.ok) {
    const apiMsg = await parseErrorMessage(response);
    return { ok: false, error: formatApiError(response.status, apiMsg) };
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
          sendResponse(await testApiKey(message.apiKey));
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
