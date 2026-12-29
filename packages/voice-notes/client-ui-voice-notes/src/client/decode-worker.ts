/**
 * Decode worker (inlined via `fn.toString()` + Blob URL, the
 * dsh-file-upload pattern): AudioContext decode → OfflineAudioContext
 * resample to 16 kHz mono → PCM16 chunk stream. Canonical 16 kHz mono PCM16
 * WAV passes through untouched (raw bytes chunked directly). Messages:
 * in `{type:'decode', buffer, mime}`; out `progress` / `chunk` (base64,
 * ≤4 MB) / `done` / `error`. Runs entirely off the UI thread.
 * @module voice-notes-client/decode-worker
 */

/** Canonical capture format for pass-through detection. */
const CANONICAL_SAMPLE_RATE = 16000

/**
 * Worker body. Written as a self-contained function so `toString()` yields
 * valid worker JS after bundling (no external references inside).
 */
function decodeWorkerMain(): void {
  const CHUNK = 3 * 1024 * 1024
  const RATE = 16000

  // m20: full canonical probe — sizes at offsets 4/40 must match the actual
  // length and the payload must be a whole number of frames; anything else
  // falls back to decode instead of uploading a mis-declared file.
  const isCanonicalWav = (bytes: Uint8Array): boolean => {
    if (bytes.length < 46 || bytes.length % 2 !== 0) return false
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const tag = (at: number): string => String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0)
    return tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt '
      && view.getUint32(16, true) === 16
      && view.getUint16(20, true) === 1
      && view.getUint16(22, true) === 1
      && view.getUint32(24, true) === RATE
      && view.getUint32(28, true) === RATE * 2
      && view.getUint16(32, true) === 2
      && view.getUint16(34, true) === 16
      && tag(36) === 'data'
      && view.getUint32(4, true) === bytes.length - 8
      && view.getUint32(40, true) === bytes.length - 44
  }

  const floatToPcm16Chunks = (samples: Float32Array): { seq: number; base64: string }[] => {
    const chunks: { seq: number; base64: string }[] = []
    const framesPerChunk = Math.floor(CHUNK / 2)
    for (let offset = 0; offset < samples.length; offset += framesPerChunk) {
      const count = Math.min(framesPerChunk, samples.length - offset)
      const bytes = new Uint8Array(count * 2)
      const view = new DataView(bytes.buffer)
      for (let i = 0; i < count; i++) {
        const value = Math.max(-1, Math.min(1, samples[offset + i] ?? 0))
        view.setInt16(i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
      chunks.push({ seq: chunks.length, base64: btoa(text) })
    }
    return chunks
  }

  const chunkRaw = (bytes: Uint8Array): { seq: number; base64: string }[] => {
    const chunks: { seq: number; base64: string }[] = []
    for (let offset = 44; offset < bytes.length; offset += CHUNK) {
      const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length))
      let text = ''
      for (let i = 0; i < slice.length; i += 8192) text += String.fromCharCode(...slice.subarray(i, i + 8192))
      chunks.push({ seq: chunks.length, base64: btoa(text) })
    }
    return chunks
  }

  globalThis.onmessage = (event: MessageEvent<{ type: string; buffer: ArrayBuffer; mime: string }>) => {
    if (event.data.type !== 'decode') return
    const bytes = new Uint8Array(event.data.buffer)
    // Progress only applies to the decode/resample path; pass-through reports immediately.
    const run = async (): Promise<{ totalBytes: number; chunks: { seq: number; base64: string }[] }> => {
      if (isCanonicalWav(bytes)) {
        const dataBytes = bytes.length - 44
        return { totalBytes: dataBytes, chunks: chunkRaw(bytes) }
      }
      // m21: decode on an OfflineAudioContext (the AudioContext constructor can
      // be denied for workers; the offline variant is the canonical decode path).
      const probe = new OfflineAudioContext(1, 1, 44100)
      const decoded = await probe.decodeAudioData(event.data.buffer)
      const frames = Math.max(1, Math.floor(decoded.duration * RATE))
      const offline = new OfflineAudioContext(1, frames, RATE)
      const source = offline.createBufferSource()
      source.buffer = decoded
      source.connect(offline.destination)
      source.start()
      const rendered = await offline.startRendering()
      const samples = rendered.getChannelData(0)
      return { totalBytes: samples.length * 2, chunks: floatToPcm16Chunks(samples) }
    }
    void run()
      .then((result) => {
        globalThis.postMessage({ type: 'done', totalBytes: result.totalBytes, durationMs: 0, chunkCount: result.chunks.length })
        for (const chunk of result.chunks) {
          globalThis.postMessage({ type: 'chunk', seq: chunk.seq, base64: chunk.base64 })
        }
        globalThis.postMessage({ type: 'finish' })
      })
      .catch((error: unknown) => {
        globalThis.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      })
  }
}

/** Worker-side message union (host face). */
export type DecodeWorkerOutgoing =
  | { type: 'done'; totalBytes: number; durationMs: number; chunkCount: number }
  | { type: 'chunk'; seq: number; base64: string }
  | { type: 'error'; message: string }
  | { type: 'finish' }

/** Protocol validation helper: the canonical-wav probe the worker mirrors. */
export function looksCanonicalWavHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 44) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (at: number): string => String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0)
  return tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt '
    && view.getUint32(16, true) === 16
    && view.getUint16(20, true) === 1
    && view.getUint16(22, true) === 1
    && view.getUint32(24, true) === CANONICAL_SAMPLE_RATE
    && view.getUint32(28, true) === CANONICAL_SAMPLE_RATE * 2
    && view.getUint16(32, true) === 2
    && view.getUint16(34, true) === 16
    && tag(36) === 'data'
}

/** Source text for the Blob-URL worker (compiled JS via toString). */
export function decodeWorkerSource(): string {
  return `(${decodeWorkerMain.toString()})()`
}
