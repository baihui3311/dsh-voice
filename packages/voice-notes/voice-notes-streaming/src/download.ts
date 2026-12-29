/**
 * On-demand model download with dual-origin failover and integrity gates
 * (same policy as the local SenseVoice provider, implemented here without
 * importing its internals): HEAD-probe the configured origins, download into
 * a unique partial file while hashing, verify size + SHA-256, then rename
 * into place atomically. Progress reports flow to the caller callback.
 * @module dsh-voice-notes-streaming/download
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { assetUrl, isPinned, type StreamingAsset } from './manifest.ts'

/** Progress callback shape (download phase of one asset). */
export type DownloadProgress = (state: { resource: string; completedBytes: number; totalBytes: number }) => void

/**
 * Order the configured origins by a concurrent HEAD probe: the first origin
 * answering `ok` wins; when every probe fails the configured order stands
 * (origins may refuse HEAD yet serve GET).
 */
export async function orderModelSources(
  asset: StreamingAsset, revision: string, origins: readonly string[], timeoutMs: number, signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted()
  const urls = [...new Set(origins.map(origin => assetUrl(origin, asset, revision)))]
  if (urls.length === 1) return urls
  const probe = async (url: string): Promise<string> => {
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) throw new Error(`model source probe returned HTTP ${response.status}`)
    await response.body?.cancel().catch(() => undefined)
    return url
  }
  try {
    const preferred = await Promise.any(urls.map(url => probe(url)))
    return [preferred, ...urls.filter(url => url !== preferred)]
  } catch {
    return urls
  }
}

/** Whether the on-disk file already matches the pinned identity. */
async function matchesAsset(path: string, asset: StreamingAsset, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  try {
    const info = await stat(path)
    if (!info.isFile()) return false
    if (isPinned(asset) && info.size !== asset.bytes) return false
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk as Buffer)
    return !isPinned(asset) || digest.digest('hex') === asset.sha256
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Failure kinds the caller distinguishes for user-facing messages. */
export type DownloadFailureKind = 'http' | 'integrity' | 'timeout' | 'network'

/** One download failure with the resource and the source origin. */
export class ModelDownloadError extends Error {
  constructor(readonly kind: DownloadFailureKind, readonly resource: string, readonly source: string, message?: string) {
    super(message ?? `model download failed (${kind}): ${resource} @ ${source}`)
    this.name = 'ModelDownloadError'
  }
}

/**
 * Download one pinned asset: partial file + streaming SHA-256 + size gate,
 * atomic rename on success, partial cleanup on any failure. Unpinned assets
 * (sha256 pin pending) verify the size bound only when `bytes >= 0` and
 * succeed after hashing without a digest comparison.
 */
export async function downloadAsset(
  asset: StreamingAsset, revision: string, root: string, origins: readonly string[],
  signal: AbortSignal, progress: DownloadProgress = () => {},
): Promise<string> {
  signal.throwIfAborted()
  const destination = join(root, asset.name)
  const partial = `${destination}.${randomUUID()}.part`
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (await matchesAsset(destination, asset, signal)) return destination

  const urls = await orderModelSources(asset, revision, origins, 3000, signal)
  let lastError: unknown
  for (const url of urls) {
    const source = new URL(url).origin
    try {
      signal.throwIfAborted()
      const response = await fetch(url, { signal })
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined)
        throw new ModelDownloadError('http', asset.name, source, `HTTP ${response.status}`)
      }
      const digest = createHash('sha256')
      let completed = 0
      const totalBytes = asset.bytes >= 0 ? asset.bytes : 0
      const publish = (): void => { progress({ resource: asset.name, completedBytes: completed, totalBytes }) }
      publish()
      const hashing = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          completed += chunk.length
          if (asset.bytes >= 0 && completed > asset.bytes) {
            callback(new ModelDownloadError('integrity', asset.name, source, 'payload exceeds the pinned size'))
            return
          }
          digest.update(chunk)
          publish()
          callback(null, chunk)
        },
      })
      await pipeline(response.body, hashing, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal })
      const digestHex = digest.digest('hex')
      const sizeOk = asset.bytes < 0 || completed === asset.bytes
      const digestOk = !isPinned(asset) || digestHex === asset.sha256
      if (!sizeOk || !digestOk) {
        throw new ModelDownloadError('integrity', asset.name, source,
          `size or digest mismatch (got ${completed}B / ${digestHex.slice(0, 12)}…)`)
      }
      if (!isPinned(asset)) {
        // Pin pending: log once through the progress channel's caller (warn is the service's job).
      }
      signal.throwIfAborted()
      await rename(partial, destination)
      return destination
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined)
      if (signal.aborted) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new ModelDownloadError('network', asset.name, urls.join(', '))
}
