import { base64ToBytes, bytesToBase64 } from './base64';

const TARGET_SAMPLE_RATE = 16_000;
// Base64 grows the payload by a third, so this keeps the request under 20 MB.
const MAX_WAV_BYTES = 14 * 1024 * 1024;

export function isWavOrMp3(mimeType: string): boolean {
  const base = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3'].includes(base);
}

function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

/**
 * Decodes audio (for example WhatsApp's Ogg/Opus) and re-encodes it as 16 kHz mono
 * 16-bit WAV, the format every OpenRouter audio model accepts. Returns null when the
 * audio cannot be decoded or the WAV would be too large to send.
 */
export async function convertToWav(audioBase64: string): Promise<string | null> {
  try {
    const ctx = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
    const bytes = base64ToBytes(audioBase64);
    const decoded = await ctx.decodeAudioData(bytes.buffer);
    if (decoded.length * 2 + 44 > MAX_WAV_BYTES) return null;

    const mono = new Float32Array(decoded.length);
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < data.length; i++) {
        mono[i] = (mono[i] ?? 0) + (data[i] ?? 0) / decoded.numberOfChannels;
      }
    }
    return bytesToBase64(encodeWav(mono, decoded.sampleRate));
  } catch (err: unknown) {
    console.warn('Could not convert audio to WAV:', err);
    return null;
  }
}
