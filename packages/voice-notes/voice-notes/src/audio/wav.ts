/**
 * Canonical PCM16 WAV writing and validation for voice notes audio:
 * the 44-byte canonical header, streaming writes (placeholder header →
 * appended PCM → fixed-position size rewrite), and crash-recovery header
 * repair. Validation mirrors `@deepseek-ai/dsh-experimental-speech-to-text`
 * `./wave` so every retained file satisfies the same canonical contract
 * (16 kHz / mono / PCM16) without a release→experimental runtime dependency.
 * @module dsh-voice-notes/audio/wav
 */

import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'

/** Byte length of the canonical PCM WAV header. */
export const PCM_WAV_HEADER_SIZE = 44

/** Canonical capture format every retained file satisfies. */
export const CANONICAL_SAMPLE_RATE = 16000
/** Canonical capture format every retained file satisfies. */
export const CANONICAL_CHANNELS = 1
/** Canonical capture format every retained file satisfies. */
export const CANONICAL_BITS_PER_SAMPLE = 16

/** Fields of one parsed PCM WAV header, named as stored on disk. */
export interface PcmWavHeader {
  /** `RIFF` chunk size: total file bytes minus 8. */
  riff_bytes: number
  /** `data` chunk size: PCM payload bytes. */
  data_bytes: number
  sample_rate: number
  channels: number
  bits_per_sample: number
}

/**
 * Parse a PCM WAV header structurally: RIFF/WAVE/fmt/data layout, one
 * `fmt ` chunk of 16 bytes, and a whole number of frames. Sample-rate,
 * channel, and bit-depth values are read but not constrained; callers that
 * require the canonical format use {@link validateCanonicalPcmWav}.
 * @param bytes - complete file or at least the first 44 bytes.
 * @returns the parsed header.
 * @throws when the bytes are not a structurally valid PCM WAV header.
 */
export function parsePcmWavHeader(bytes: Uint8Array): PcmWavHeader {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (data.length < PCM_WAV_HEADER_SIZE
    || data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE'
    || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16
    || data.readUInt16LE(20) !== 1
    || data.toString('ascii', 36, 40) !== 'data') {
    throw new Error('audio is not a PCM WAV file')
  }
  return {
    riff_bytes: data.readUInt32LE(4),
    data_bytes: data.readUInt32LE(40),
    sample_rate: data.readUInt32LE(24),
    channels: data.readUInt16LE(22),
    bits_per_sample: data.readUInt16LE(34),
  }
}

/**
 * Validate a complete canonical 16 kHz mono PCM16 WAV recording, rejecting
 * inconsistent lengths. Behavior and bounds mirror the experimental
 * speech-to-text `./wave` validator.
 * @param audio - complete wire bytes.
 * @param maxDurationSeconds - maximum admitted recording duration.
 * @returns the recording duration in seconds.
 * @throws when the bytes are not canonical or exceed the duration cap.
 */
/* jscpd:ignore-start -- deliberately mirrors dsh-experimental-speech-to-text
   ./wave so a release package validates the same canonical contract without a
   runtime dependency on an experimental package. */
export function validateCanonicalPcmWav(audio: Uint8Array, maxDurationSeconds: number): number {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.length < PCM_WAV_HEADER_SIZE + 2
    || data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE'
    || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16
    || data.readUInt16LE(20) !== 1
    || data.readUInt16LE(22) !== CANONICAL_CHANNELS
    || data.readUInt32LE(24) !== CANONICAL_SAMPLE_RATE
    || data.readUInt32LE(28) !== CANONICAL_SAMPLE_RATE * CANONICAL_CHANNELS * 2
    || data.readUInt16LE(32) !== 2
    || data.readUInt16LE(34) !== CANONICAL_BITS_PER_SAMPLE
    || data.toString('ascii', 36, 40) !== 'data'
    || data.readUInt32LE(4) !== data.length - 8
    || data.readUInt32LE(40) !== data.length - PCM_WAV_HEADER_SIZE
    || (data.length - PCM_WAV_HEADER_SIZE) % 2 !== 0) {
    throw new Error('audio must be a canonical 16 kHz mono PCM16 WAV recording')
  }
  const seconds = (data.length - PCM_WAV_HEADER_SIZE) / (CANONICAL_SAMPLE_RATE * CANONICAL_CHANNELS * 2)
  if (seconds > maxDurationSeconds) throw new Error(`audio exceeds ${maxDurationSeconds} seconds`)
  return seconds
}
/* jscpd:ignore-end */

/**
 * Build the 44-byte canonical placeholder header with zeroed `RIFF`/`data`
 * sizes, written at file creation so a crash mid-recording leaves a
 * repairable file (see {@link repairPcmWavHeader}).
 */
export function placeholderWavHeader(): Buffer {
  const header = Buffer.alloc(PCM_WAV_HEADER_SIZE, 0)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(CANONICAL_CHANNELS, 22)
  header.writeUInt32LE(CANONICAL_SAMPLE_RATE, 24)
  header.writeUInt32LE(CANONICAL_SAMPLE_RATE * CANONICAL_CHANNELS * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(CANONICAL_BITS_PER_SAMPLE, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(0, 40)
  return header
}

/**
 * Stream one recording to disk as canonical WAV. Creation writes the
 * placeholder header; appends stream PCM sequentially; {@link finalize}
 * rewrites the `RIFF`/`data` sizes in place at fixed offsets. A file closed
 * without finalize stays repairable via {@link repairPcmWavHeader}.
 */
export class StreamingWavWriter {
  private written = 0
  private finalized = false

  private constructor(private readonly handle: FileHandle) {}

  /**
   * Create (or truncate) `path` and write the placeholder header.
   * Missing parent directories must be created by the caller.
   */
  static async create(path: string): Promise<StreamingWavWriter> {
    const handle = await open(path, 'w')
    try {
      await handle.write(placeholderWavHeader())
    } catch (error) {
      await handle.close()
      throw error
    }
    return new StreamingWavWriter(handle)
  }

  /** PCM bytes appended so far, excluding the header. */
  get dataBytes(): number {
    return this.written
  }

  /**
   * Append one chunk of PCM16 frames; chunk lengths must be even.
   * @throws after {@link finalize} closed the stream.
   */
  async append(chunk: Uint8Array): Promise<void> {
    if (this.finalized) throw new Error('voice notes audio stream is already finalized')
    if (chunk.byteLength % 2 !== 0) throw new Error('PCM16 audio chunks must carry a whole number of frames')
    const result = await this.handle.write(chunk)
    this.written += result.bytesWritten
  }

  /**
   * Rewrite the `RIFF`/`data` size fields at fixed offsets to match the
   * appended bytes, then close the file. Idempotent; later appends reject.
   */
  async finalize(): Promise<void> {
    if (this.finalized) return
    this.finalized = true
    const sizes = Buffer.alloc(8, 0)
    sizes.writeUInt32LE(this.written + 36, 0)
    sizes.writeUInt32LE(this.written, 4)
    try {
      await this.handle.write(sizes.subarray(0, 4), 0, 4, 4)
      await this.handle.write(sizes.subarray(4, 8), 0, 4, 40)
    } finally {
      await this.handle.close()
    }
  }

  /**
   * Close the file without rewriting sizes, leaving the placeholder header
   * intact for crash recovery. Idempotent.
   */
  async close(): Promise<void> {
    if (this.finalized) return
    this.finalized = true
    await this.handle.close()
  }

  /** `using` support: closes without finalizing (recovery stays possible). */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

/**
 * Repair one WAV file after a crash: rewrite the `RIFF`/`data` sizes from the
 * file's actual length. A trailing odd byte (partial frame) is excluded from
 * the declared sizes but kept on disk.
 * @param path - the file to repair in place.
 * @returns the declared PCM payload size in bytes.
 * @throws when the file is shorter than a header or no longer a RIFF/WAVE file.
 */
export async function repairPcmWavHeader(path: string): Promise<{ dataBytes: number }> {
  const handle = await open(path, 'r+')
  try {
    const { size } = await handle.stat()
    if (size < PCM_WAV_HEADER_SIZE) throw new Error(`voice notes audio at "${path}" has no complete header to repair`)
    const magic = Buffer.alloc(12, 0)
    await handle.read(magic, 0, 12, 0)
    if (magic.toString('ascii', 0, 4) !== 'RIFF' || magic.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`voice notes audio at "${path}" is not a WAV file and cannot be repaired`)
    }
    // PCM16 frames are 2 bytes; a torn final frame is not declared.
    const dataBytes = Math.floor((size - PCM_WAV_HEADER_SIZE) / 2) * 2
    const sizes = Buffer.alloc(8, 0)
    sizes.writeUInt32LE(dataBytes + 36, 0)
    sizes.writeUInt32LE(dataBytes, 4)
    await handle.write(sizes.subarray(0, 4), 0, 4, 4)
    await handle.write(sizes.subarray(4, 8), 0, 4, 40)
    return { dataBytes }
  } finally {
    await handle.close()
  }
}
