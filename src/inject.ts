import { bytesToBase64 } from './base64';
import { BRIDGE_SOURCE, isBridgeMessage, type BridgeMessage } from './messages';

const MAX_CAPTURED = 20;

interface CapturedAudio {
  seq: number;
  url: string;
  blob: Blob;
  mimeType: string;
}

const capturedAudios: CapturedAudio[] = [];
const urlToEntry = new Map<string, CapturedAudio>();
let totalCount = 0;

function postToContent(msg: BridgeMessage): void {
  window.postMessage(msg, window.location.origin);
}

// WhatsApp Web decodes encrypted voice notes into memory and creates blob: URLs
// only on playback. Wrapping createObjectURL in the MAIN world lets us keep a
// reference to the audio Blob before WhatsApp plays or revokes it.
const originalCreateObjectURL = URL.createObjectURL.bind(URL);

URL.createObjectURL = function wrappedCreateObjectURL(obj: Blob | MediaSource): string {
  const url = originalCreateObjectURL(obj);

  if (obj instanceof Blob && obj.type.toLowerCase().startsWith('audio/')) {
    totalCount += 1;
    const entry: CapturedAudio = {
      seq: totalCount,
      url,
      blob: obj,
      mimeType: obj.type,
    };

    capturedAudios.push(entry);
    urlToEntry.set(url, entry);

    while (capturedAudios.length > MAX_CAPTURED) {
      const evicted = capturedAudios.shift();
      if (evicted && urlToEntry.get(evicted.url) === evicted) {
        urlToEntry.delete(evicted.url);
      }
    }

    postToContent({
      source: BRIDGE_SOURCE,
      type: 'AUDIO_CAPTURED',
      count: totalCount,
      url,
      mimeType: obj.type,
    });
  }

  return url;
};

window.addEventListener('message', async (event: MessageEvent<unknown>) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (!isBridgeMessage(event.data)) return;
  const data = event.data;

  if (data.type === 'GET_COUNT') {
    postToContent({
      source: BRIDGE_SOURCE,
      type: 'COUNT',
      requestId: data.requestId,
      count: totalCount,
    });
    return;
  }

  if (data.type === 'GET_AUDIO') {
    const { requestId, afterCount, fallbackUrl } = data;
    let entry: CapturedAudio | null = null;

    for (let i = capturedAudios.length - 1; i >= 0; i--) {
      const candidate = capturedAudios[i];
      if (candidate && candidate.seq > afterCount) {
        entry = candidate;
        break;
      }
    }

    if (!entry && fallbackUrl.startsWith('blob:')) {
      entry = urlToEntry.get(fallbackUrl) ?? null;
    }

    if (!entry) {
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: false,
        error: 'No matching audio blob was captured.',
      });
      return;
    }

    try {
      const buffer = await entry.blob.arrayBuffer();
      const audioBase64 = bytesToBase64(new Uint8Array(buffer));
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: true,
        audioBase64,
        mimeType: entry.mimeType,
      });
    } catch (err: unknown) {
      console.error('Failed to read captured audio blob:', err);
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: false,
        error: 'Could not read captured audio bytes.',
      });
    }
  }
});
