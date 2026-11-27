import { bytesToBase64 } from './base64';
import { BRIDGE_SOURCE, isBridgeMessage, type BridgeMessage } from './messages';

const MAX_TRACKED = 50;

interface PlayedMedia {
  seq: number;
  url: string;
  element: HTMLMediaElement;
}

const blobsByUrl = new Map<string, Blob>();
const played: PlayedMedia[] = [];
let playCount = 0;

function postToContent(msg: BridgeMessage): void {
  window.postMessage(msg, window.location.origin);
}

function trimOldest<K, V>(map: Map<K, V>): void {
  while (map.size > MAX_TRACKED) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

// WhatsApp may revoke a voice note's blob: URL after loading it, so keep the Blob
// itself to be able to read the bytes later.
const originalCreateObjectURL = URL.createObjectURL.bind(URL);
URL.createObjectURL = function wrappedCreateObjectURL(obj: Blob | MediaSource): string {
  const url = originalCreateObjectURL(obj);
  if (obj instanceof Blob) {
    blobsByUrl.set(url, obj);
    trimOldest(blobsByUrl);
  }
  return url;
};

// WhatsApp often decodes voice notes before the user presses play, and may play them
// through detached Audio() elements, so watch playback itself instead of the DOM.
const originalPlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function wrappedPlay(this: HTMLMediaElement): Promise<void> {
  const url = this.currentSrc || this.src;
  if (url) {
    playCount += 1;
    played.push({ seq: playCount, url, element: this });
    if (played.length > MAX_TRACKED) played.shift();
    postToContent({ source: BRIDGE_SOURCE, type: 'AUDIO_CAPTURED', count: playCount });
  }
  return originalPlay.call(this);
};

async function readAudio(url: string): Promise<Blob> {
  const kept = blobsByUrl.get(url);
  if (kept) return kept;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

function latestAfter(afterCount: number): PlayedMedia | undefined {
  const last = played.at(-1);
  return last && last.seq > afterCount ? last : undefined;
}

window.addEventListener('message', async (event: MessageEvent<unknown>) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (!isBridgeMessage(event.data)) return;
  const data = event.data;

  if (data.type === 'GET_COUNT') {
    postToContent({ source: BRIDGE_SOURCE, type: 'COUNT', requestId: data.requestId, count: playCount });
    return;
  }

  if (data.type === 'PAUSE_PLAYBACK') {
    latestAfter(data.afterCount)?.element.pause();
    return;
  }

  if (data.type === 'GET_AUDIO') {
    const { requestId, afterCount } = data;
    const media = latestAfter(afterCount);
    if (!media) {
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: false,
        error: 'No voice note playback was detected.',
      });
      return;
    }

    try {
      const blob = await readAudio(media.url);
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: true,
        audioBase64: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
        mimeType: blob.type.startsWith('audio/') ? blob.type : 'audio/ogg',
      });
    } catch (err: unknown) {
      console.error('Failed to read voice note audio:', err);
      postToContent({
        source: BRIDGE_SOURCE,
        type: 'AUDIO_DATA',
        requestId,
        ok: false,
        error: 'Could not read the voice note audio.',
      });
    }
  }
});
