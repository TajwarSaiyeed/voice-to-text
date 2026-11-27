export const STORAGE_KEYS = {
  encryptedApiKey: 'encryptedApiKey',
  apiKeyLast4: 'apiKeyLast4',
  model: 'model',
  translateTo: 'translateTo',
  mode: 'mode',
} as const;

export interface StoredApiKey {
  iv: string;
  ciphertext: string;
}

export interface Settings {
  model: string;
  translateTo: string;
  mode: 'transcript' | 'summary';
}

export const DEFAULT_SETTINGS: Settings = {
  model: 'gemini-flash-lite-latest',
  translateTo: '',
  mode: 'transcript',
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStoredApiKey(value: unknown): value is StoredApiKey {
  return (
    isRecord(value) &&
    typeof value.iv === 'string' &&
    value.iv.length > 0 &&
    typeof value.ciphertext === 'string' &&
    value.ciphertext.length > 0
  );
}

export async function getSettings(): Promise<Settings> {
  const stored: Record<string, unknown> = await chrome.storage.local.get({ ...DEFAULT_SETTINGS });
  const rawModel = stored[STORAGE_KEYS.model];
  const rawTranslateTo = stored[STORAGE_KEYS.translateTo];
  const rawMode = stored[STORAGE_KEYS.mode];

  return {
    model:
      typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : DEFAULT_SETTINGS.model,
    translateTo:
      typeof rawTranslateTo === 'string' ? rawTranslateTo : DEFAULT_SETTINGS.translateTo,
    mode: rawMode === 'summary' ? 'summary' : 'transcript',
  };
}

export type TranscribeResponse =
  | { ok: true; text: string }
  | { ok: false; error: string; code?: 'MISSING_KEY' };

export type SimpleResponse = { ok: true } | { ok: false; error: string };

export type RuntimeMessage =
  | { type: 'TEST_API_KEY'; apiKey?: string }
  | { type: 'OPEN_OPTIONS' };

export interface RuntimeResponseMap {
  TEST_API_KEY: SimpleResponse;
  OPEN_OPTIONS: SimpleResponse;
}

export type ResponseFor<M extends RuntimeMessage> = RuntimeResponseMap[M['type']];

export function isRuntimeMessage(data: unknown): data is RuntimeMessage {
  if (!isRecord(data) || typeof data.type !== 'string') return false;
  switch (data.type) {
    case 'TEST_API_KEY':
      return data.apiKey === undefined || typeof data.apiKey === 'string';
    case 'OPEN_OPTIONS':
      return true;
    default:
      return false;
  }
}

export function sendToBackground<M extends RuntimeMessage>(msg: M): Promise<ResponseFor<M>> {
  return chrome.runtime.sendMessage<M, ResponseFor<M>>(msg);
}

export const TRANSCRIBE_PORT = 'transcribe';
const KEEPALIVE_MS = 20_000;

export interface TranscribeRequest {
  type: 'TRANSCRIBE';
  audioBase64: string;
  mimeType: string;
}

export type TranscribePortMessage =
  | { type: 'PROGRESS'; status: string }
  | { type: 'RESULT'; result: TranscribeResponse };

export function isTranscribeRequest(data: unknown): data is TranscribeRequest {
  return (
    isRecord(data) &&
    data.type === 'TRANSCRIBE' &&
    typeof data.audioBase64 === 'string' &&
    typeof data.mimeType === 'string'
  );
}

// A one-shot sendMessage lets Chrome stop the MV3 service worker while Gemini is still
// answering. An open port with periodic pings keeps it alive and carries progress updates.
export function transcribeInBackground(
  audioBase64: string,
  mimeType: string,
  onProgress: (status: string) => void
): Promise<TranscribeResponse> {
  return new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: TRANSCRIBE_PORT });
    const ping = setInterval(() => port.postMessage({ type: 'PING' }), KEEPALIVE_MS);

    function finish(result: TranscribeResponse): void {
      clearInterval(ping);
      port.disconnect();
      resolve(result);
    }

    port.onMessage.addListener((msg: TranscribePortMessage) => {
      if (msg.type === 'PROGRESS') onProgress(msg.status);
      else finish(msg.result);
    });
    port.onDisconnect.addListener(() => {
      clearInterval(ping);
      resolve({ ok: false, error: 'The extension stopped while transcribing. Try again.' });
    });

    const request: TranscribeRequest = { type: 'TRANSCRIBE', audioBase64, mimeType };
    port.postMessage(request);
  });
}

export const BRIDGE_SOURCE = 'vtt-whatsapp-audio-bridge';

export type AudioDataResult =
  | { ok: true; audioBase64: string; mimeType: string }
  | { ok: false; error: string };

export type BridgeMessage =
  | { source: typeof BRIDGE_SOURCE; type: 'GET_COUNT'; requestId: string }
  | {
      source: typeof BRIDGE_SOURCE;
      type: 'GET_AUDIO';
      requestId: string;
      afterCount: number;
    }
  | { source: typeof BRIDGE_SOURCE; type: 'PAUSE_PLAYBACK'; afterCount: number }
  | { source: typeof BRIDGE_SOURCE; type: 'AUDIO_CAPTURED'; count: number }
  | { source: typeof BRIDGE_SOURCE; type: 'COUNT'; requestId: string; count: number }
  | {
      source: typeof BRIDGE_SOURCE;
      type: 'AUDIO_DATA';
      requestId: string;
      ok: true;
      audioBase64: string;
      mimeType: string;
    }
  | {
      source: typeof BRIDGE_SOURCE;
      type: 'AUDIO_DATA';
      requestId: string;
      ok: false;
      error: string;
    };

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (!isRecord(data) || data.source !== BRIDGE_SOURCE || typeof data.type !== 'string') {
    return false;
  }
  switch (data.type) {
    case 'GET_COUNT':
      return typeof data.requestId === 'string';
    case 'GET_AUDIO':
      return (
        typeof data.requestId === 'string' &&
        typeof data.afterCount === 'number'
      );
    case 'PAUSE_PLAYBACK':
      return typeof data.afterCount === 'number';
    case 'AUDIO_CAPTURED':
      return typeof data.count === 'number';
    case 'COUNT':
      return typeof data.requestId === 'string' && typeof data.count === 'number';
    case 'AUDIO_DATA':
      if (typeof data.requestId !== 'string' || typeof data.ok !== 'boolean') {
        return false;
      }
      return data.ok
        ? typeof data.audioBase64 === 'string' && typeof data.mimeType === 'string'
        : typeof data.error === 'string';
    default:
      return false;
  }
}
