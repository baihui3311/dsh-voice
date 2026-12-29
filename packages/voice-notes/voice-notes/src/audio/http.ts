/**
 * Same-origin read-only audio endpoint: `GET /voice-notes/audio/<id>.wav` with
 * HTTP Range support so `<audio>` seeking drags natively. Security has one
 * home here: every request passes the composition's connection fence
 * (`requestRejection`) before any path resolves.
 * @module dsh-voice-notes/audio/http
 */

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { PCM_WAV_HEADER_SIZE } from './wav.ts'
import type { VoiceStore } from '../store.ts'

/** Route prefix; the id follows as `/voice-notes/audio/<id>.wav`. */
export const AUDIO_PREFIX_PATH = '/voice-notes/audio'

/** Recording id extraction from the request pathname. */
const AUDIO_PATH_PATTERN = /^\/voice-notes\/audio\/(\d+)\.wav$/

/** Trust surface consumed here; the browser-side connection package owns the full type. */
interface AudioConnection {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** One parsed `Range: bytes=...` header. */
interface ByteRange {
  start: number
  /** Inclusive end; `null` extends to the final byte. */
  end: number | null
}

/**
 * Register the audio routes on the composition's web server.
 * @param ctx - host context carrying `webServer` (and optionally `connection`).
 * @param store - voice notes store supplying the recording rows.
 * @param audioDir - absolute directory the rows' relative audio paths resolve against.
 * @returns route disposer, or an empty disposer when the composition has no web server.
 */
export function registerAudioRoutes(ctx: Context, store: VoiceStore, audioDir: string): () => void {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return () => {}
  // Fail-closed (M8): the fence is load-bearing for every route — refuse to
  // register when the composition provides no connection service, instead of
  // silently serving unauthenticated audio.
  const connection = ctx.get('connection') as AudioConnection | undefined
  if (connection === undefined) {
    const logger = (ctx as { logger?: { warn(message: string): void } }).logger
    logger?.warn('voice-notes: no connection service; audio endpoint NOT registered (fail-closed)')
    return () => {}
  }
  const root = resolve(audioDir)

  const reject = (req: IncomingMessage, res: ServerResponse): boolean => {
    // Fail-closed: a fence that vanishes mid-flight yields 503, never a pass.
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  return webServer.register({
    kind: 'prefix',
    path: AUDIO_PREFIX_PATH,
    handler: async (req, res) => {
      if (reject(req, res)) return
      if (req.method !== 'GET') {
        res.statusCode = 405
        res.setHeader('allow', 'GET')
        res.end()
        return
      }
      const pathname = new URL(String(req.url), 'http://localhost')
      const id = AUDIO_PATH_PATTERN.exec(pathname.pathname)?.[1]
      const recordingId = id === undefined ? null : Number(id)
      if (recordingId === null || !Number.isSafeInteger(recordingId)) {
        sendJson(res, 404, { code: 'not-found', message: 'no such audio resource' })
        return
      }
      const row = await store.getRecording(recordingId)
      if (row?.audio_path == null) {
        sendJson(res, 404, { code: 'not-found', message: 'recording keeps no audio' })
        return
      }
      // Rows store paths relative to the audio directory; a stored absolute or
      // upward-relative path must never escape the root.
      const filePath = resolve(root, row.audio_path)
      if (filePath !== root && !filePath.startsWith(root + '\\') && !filePath.startsWith(root + '/')) {
        sendJson(res, 404, { code: 'not-found', message: 'no such audio resource' })
        return
      }
      let size: number
      try {
        size = (await stat(filePath)).size
      } catch {
        sendJson(res, 404, { code: 'not-found', message: 'audio file is missing' })
        return
      }
      const range = parseRange(req.headers.range, size)
      if (range === 'invalid') {
        res.statusCode = 416
        res.setHeader('content-range', `bytes */${size}`)
        res.end()
        return
      }
      // Phase-4 片段导出: `?from=&to=` (milliseconds) crops the retained WAV
      // to the selected utterance span — fresh 44-byte header plus the even-
      // aligned PCM byte window, streamed as an attachment. Takes precedence
      // over HTTP Range (a crop is always a fresh full-body download).
      const crop = parseCropQuery(pathname.searchParams, row.duration_ms, size - PCM_WAV_HEADER_SIZE)
      if (crop !== null && typeof crop !== 'number') {
        const payloadBytes = crop.endByte - crop.startByte
        const header = croppedWavHeader(payloadBytes)
        res.statusCode = 200
        res.setHeader('content-type', 'audio/wav')
        res.setHeader('content-length', String(PCM_WAV_HEADER_SIZE + payloadBytes))
        res.setHeader('accept-ranges', 'none')
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-disposition',
          `attachment; filename="voice-notes-${recordingId}-${crop.fromMs}-${crop.toMs}.wav"`)
        res.write(header)
        const slice = createReadStream(filePath, { start: crop.startByte, end: crop.endByte - 1 })
        slice.on('error', () => {
          if (!res.headersSent) sendJson(res, 500, { code: 'internal', message: 'audio read failed' })
          else res.destroy()
        })
        slice.pipe(res)
        res.on('close', () => { slice.destroy() })
        return
      }
      if (typeof crop === 'number') {
        // 400 with the offending bound; the client validates first, this is the backstop.
        sendJson(res, 400, { code: 'invalid-range', message: 'clip window must satisfy 0 <= from < to <= durationMs', durationMs: crop })
        return
      }
      const start = range === null ? 0 : range.start
      const end = range === null ? size - 1 : (range.end ?? size - 1)
      res.statusCode = range === null ? 200 : 206
      res.setHeader('content-type', 'audio/wav')
      res.setHeader('accept-ranges', 'bytes')
      res.setHeader('content-length', String(end - start + 1))
      res.setHeader('cache-control', 'no-store')
      if (range !== null) res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
      if (pathname.searchParams.get('download') === '1') {
        // m13: strip control characters (RFC 6266 text) before encoding.
        const name = (row.title !== '' ? row.title : `recording-${recordingId}`)
          .replace(/[\x00-\x1f\\/:*?"<>|]/g, '')
          .trim()
        res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}.wav`)
      }
      const stream = createReadStream(filePath, { start, end })
      stream.on('error', () => {
        if (!res.headersSent) sendJson(res, 500, { code: 'internal', message: 'audio read failed' })
        else res.destroy()
      })
      stream.pipe(res)
      res.on('close', () => { stream.destroy() })
    },
  })
}

/** One validated clip window mapped to file byte offsets. */
interface ClipWindow {
  fromMs: number
  toMs: number
  startByte: number
  /** Exclusive end byte (header excluded). */
  endByte: number
}

/**
 * Parse the `from`/`to` millisecond crop query.
 * @returns the byte window, a `number` carrying the duration when the window
 * is invalid (400 backstop), or `null` when no crop was requested. The byte
 * window clamps to the actual file payload so a stale `duration_ms` never
 * reads past EOF.
 */
function parseCropQuery(params: URLSearchParams, durationMs: number, fileDataBytes: number): ClipWindow | number | null {
  const fromRaw = params.get('from')
  const toRaw = params.get('to')
  if (fromRaw === null && toRaw === null) return null
  const from = Number(fromRaw)
  const to = Number(toRaw)
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to) return durationMs
  if (durationMs > 0 && to > durationMs) return durationMs
  const bytesPerMs = 32 // canonical 16 kHz mono PCM16
  const startByte = PCM_WAV_HEADER_SIZE + Math.floor(from * bytesPerMs)
  const endByte = PCM_WAV_HEADER_SIZE + Math.min(fileDataBytes, Math.ceil(to * bytesPerMs))
  if (endByte - startByte < 2) return durationMs
  return { fromMs: from, toMs: to, startByte, endByte }
}

/** Build the 44-byte canonical header for one cropped payload size. */
function croppedWavHeader(dataBytes: number): Buffer {
  const header = placeholderHeaderShape()
  header.writeUInt32LE(dataBytes + 36, 4)
  header.writeUInt32LE(dataBytes, 40)
  return header
}

/** The canonical header shape with zeroed sizes. */
function placeholderHeaderShape(): Buffer {
  const header = Buffer.alloc(PCM_WAV_HEADER_SIZE, 0)
  header.write('RIFF', 0, 'ascii')
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24)
  header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  return header
}

/**
 * Parse one `bytes` range header against the resource size.
 * @returns `null` for absent or unsatisfiable-free full requests, a bounded
 * range, or `'invalid'` when the header is syntactically wrong or unsatisfiable.
 */
function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (header === undefined || header === '' || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return 'invalid'
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return 'invalid'
  if (rawStart === '') {
    // Suffix form: the last N bytes.
    const length = Number(rawEnd)
    if (length === 0) return 'invalid'
    return { start: Math.max(0, size - length), end: size - 1 }
  }
  const start = Number(rawStart)
  if (start >= size) return 'invalid'
  if (rawEnd === '') return { start, end: null }
  const end = Number(rawEnd)
  if (end < start) return 'invalid'
  return { start, end: Math.min(end, size - 1) }
}

/** JSON error response (no-store; codes mirror the other web routes). */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}
