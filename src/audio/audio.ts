import type { SourceAudio } from "../types";

/** Decode any browser-supported audio file to interleaved stereo PCM at `targetRate`. */
export async function decodeAudioFile(file: File | Blob, title: string, origin: string, targetRate = 44100): Promise<SourceAudio> {
  const bytes = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(2, 1, targetRate);
  const buffer = await ctx.decodeAudioData(bytes);
  const frames = Math.ceil(buffer.duration * targetRate);
  const render = new OfflineAudioContext(2, frames, targetRate);
  const source = render.createBufferSource();
  source.buffer = buffer;
  source.connect(render.destination);
  source.start();
  const rendered = await render.startRendering();
  const left = rendered.getChannelData(0);
  const right = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : left;
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    pcm[i * 2] = left[i];
    pcm[i * 2 + 1] = right[i];
  }
  return { title, pcm, sampleRate: targetRate, durationSec: buffer.duration, origin };
}

/** Encode interleaved stereo PCM as 16-bit WAV. Chunked Blob parts:
 *  peak extra memory ~2 MB instead of one full-song ArrayBuffer copy
 *  (~42 MB for 4 min) on top of the PCM itself. */
export function encodeWav(pcm: Float32Array, sampleRate: number): Blob {
  const dataBytes = pcm.length * 2;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  const parts: BlobPart[] = [header];
  const CHUNK = 1 << 20; // samples per part (~2 MB)
  for (let start = 0; start < pcm.length; start += CHUNK) {
    const n = Math.min(CHUNK, pcm.length - start);
    const chunk = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const v = Math.max(-1, Math.min(1, pcm[start + i]));
      chunk[i] = Math.round(v * 32767);
    }
    parts.push(chunk.buffer);
  }
  return new Blob(parts, { type: "audio/wav" });
}

/** Encode Int16 stem PCM as WAV with zero conversion (chunked parts
 *  are views into the stem buffer; Blob copies them). */
export function encodeWav16(pcm16: Int16Array, sampleRate: number): Blob {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  const dataBytes = pcm16.length * 2;
  writeAscii(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE"); writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 2, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true); view.setUint16(32, 4, true);
  view.setUint16(34, 16, true); writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  const parts: BlobPart[] = [header];
  const CHUNK = 1 << 20;
  for (let start = 0; start < pcm16.length; start += CHUNK) {
    parts.push(pcm16.subarray(start, Math.min(pcm16.length, start + CHUNK)) as BlobPart);
  }
  return new Blob(parts, { type: "audio/wav" });
}

/**
 * Downmix interleaved stereo PCM to 16 kHz mono 16-bit WAV — the
 * Whisper transcription upload (v0.7.35). ~1.9 MB per minute instead
 * of ~10.6 MB for 44.1 kHz stereo, and the companion script's native
 * rate. Linear-interpolation resample is fine for speech/singing ASR.
 * Accepts Float32 (source) or Int16 (stem) without a float copy.
 */
export function encodeMono16kWav(
  pcm: Float32Array | Int16Array, sampleRate: number,
): Blob {
  const frames = Math.floor(pcm.length / 2);
  const outFrames = Math.max(0, Math.floor(frames * 16000 / sampleRate));
  const mono = new Int16Array(outFrames);
  const scale = pcm instanceof Int16Array ? 1 : 32767;
  for (let i = 0; i < outFrames; i++) {
    const pos = i * sampleRate / 16000;
    const at = Math.min(frames - 2, Math.floor(pos));
    const frac = pos - at;
    const sample = (frame: number) =>
      ((pcm[frame * 2] as number) + (pcm[frame * 2 + 1] as number)) / 2;
    const value = (sample(at) * (1 - frac) + sample(at + 1) * frac) * scale;
    mono[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
  }
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  const dataBytes = mono.length * 2;
  writeAscii(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE"); writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeAscii(36, "data"); view.setUint32(40, dataBytes, true);
  return new Blob([header, mono.buffer], { type: "audio/wav" });
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  // Android Chrome/Firefox ignore click() on a detached anchor.
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
