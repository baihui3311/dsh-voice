/**
 * Decode driver on the main thread: spawns the Blob-URL worker per file,
 * streams PCM16 chunks (base64) through `onChunk`, resolves with the totals.
 * The page must stay open while this runs (§5.5); the server-side job
 * continues after upload completes.
 * @module voice-notes-client/decode
 */

import { decodeWorkerSource, type DecodeWorkerOutgoing } from './decode-worker.ts'

/** Outcome of one decoded file. */
export interface DecodeResult {
  totalBytes: number
  chunkCount: number
}

/** Progress callback (decode + upload stages both feed it). */
export type DecodeProgress = (percent: number) => void

/**
 * Decode one audio file into PCM16 chunk base64 strings.
 * @param buffer - the whole file bytes (transferred to the worker).
 * @param mime - the file's MIME type (unused by decodeAudioData but kept in the protocol).
 * @param onChunk - one callback per chunk, in order.
 * @param onProgress - decode-phase progress (0–100).
 */
export function decodeToChunks(
  buffer: ArrayBuffer,
  mime: string,
  onChunk: (seq: number, base64: string) => void,
  onProgress?: DecodeProgress,
  /** m10: called when the worker reports totalBytes (decode complete). */
  onDone?: (totalBytes: number) => void,
): Promise<DecodeResult> {
  return new Promise<DecodeResult>((resolve, reject) => {
    const blobUrl = URL.createObjectURL(new Blob([decodeWorkerSource()], { type: 'text/javascript' }))
    let worker: Worker
    try {
      worker = new Worker(blobUrl, { name: 'voice-notes-decode' })
    } catch (error) {
      URL.revokeObjectURL(blobUrl)
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    let totalBytes = 0
    let chunkCount = 0
    const finish = (failure?: unknown): void => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
      URL.revokeObjectURL(blobUrl)
      if (failure !== undefined) reject(failure instanceof Error ? failure : new Error(JSON.stringify(failure)))
      else resolve({ totalBytes, chunkCount })
    }
    worker.onmessage = (event: MessageEvent<DecodeWorkerOutgoing>) => {
      const message = event.data
      if (message.type === 'chunk') {
        onChunk(message.seq, message.base64)
        chunkCount += 1
        return
      }
      if (message.type === 'done') {
        totalBytes = message.totalBytes
        onDone?.(message.totalBytes)
        onProgress?.(100)
        return
      }
      if (message.type === 'finish') {
        finish()
        return
      }
      // The union is fully narrowed at this point: the last member is 'error'.
      finish(new Error(message.message))
    }
    worker.onerror = (event) => { finish(new Error(event.message)) }
    // Transfer the buffer: the caller's view is dead after this call.
    worker.postMessage({ type: 'decode', buffer, mime }, [buffer])
  })
}
