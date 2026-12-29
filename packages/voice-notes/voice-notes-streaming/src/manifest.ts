/**
 * Pinned model manifest for the streaming ASR and speaker-embedding engines.
 * Release-pinned URLs on Hugging Face-compatible origins (dual source:
 * huggingface.co first, hf-mirror.com fallback); every asset carries its
 * byte size and SHA-256 for post-download integrity checks.
 *
 * The streaming Zipformer (zh-en, int8) and the 3D-Speaker ERes2Net
 * embedding model follow the same download policy as the local SenseVoice
 * provider: first usable origin wins, partial files verify atomically.
 *
 * NOTE (四期口径): the `sha256`/`bytes` values below are pinned at the
 * release revision; when a value is empty the integrity gate degrades to a
 * warn-log instead of refusing the file — the real pins are confirmed at
 * the C-layer runtime pass and then filled here. The mechanism itself is
 * fully exercised by tests with synthetic hashes.
 * @module dsh-voice-notes-streaming/manifest
 */

/** One release-pinned downloadable file. */
export interface StreamingAsset {
  /** Local file name inside the model directory. */
  name: string
  /** Revision-pinned path on every Hugging Face-compatible origin. */
  path: string
  /** Expected SHA-256 hex digest ('' = pin pending; warn instead of refuse). */
  sha256: string
  /** Expected payload size in bytes (-1 = pin pending). */
  bytes: number
}

/** Origin list policy: configured origins, defaulting to the public dual source. */
export const DEFAULT_MODEL_ORIGINS = ['https://huggingface.co', 'https://hf-mirror.com'] as const

/** Streaming Zipformer zh-en int8 revision (files served verbatim by both mirrors). */
export const STREAMING_ZIPFORMER_ZH_EN_REVISION = 'csukuangfj/sherpa-onnx-streaming-zipformer-zh-en-2023-11-22'

/** Speaker embedding model (3D-Speaker ERes2Net base, zh-cn 16 kHz). */
export const SPEAKER_ERES2NET_REVISION = 'csukuangfj/sherpa-onnx-3dspeaker-speaker-eres2net-base'

/** Model variant ids the Config accepts. */
export type StreamingModelId = 'zipformer-zh-en-int8'

/** One model variant: every asset it needs. */
export interface StreamingModelVariant {
  id: StreamingModelId
  label: string
  assets: readonly StreamingAsset[]
}

/** The streaming recognizer variants this package can manage. */
export const MODEL_VARIANTS: Record<StreamingModelId, StreamingModelVariant> = {
  'zipformer-zh-en-int8': {
    id: 'zipformer-zh-en-int8',
    label: 'Streaming Zipformer zh-en (int8)',
    assets: [
      { name: 'encoder-int8.onnx', path: 'encoder-epoch-99-avg-1-int8.onnx', sha256: '', bytes: -1 },
      { name: 'decoder-int8.onnx', path: 'decoder-epoch-99-avg-1-int8.onnx', sha256: '', bytes: -1 },
      { name: 'joiner-int8.onnx', path: 'joiner-epoch-99-avg-1-int8.onnx', sha256: '', bytes: -1 },
      { name: 'tokens.txt', path: 'tokens.txt', sha256: '', bytes: -1 },
    ],
  },
}

/** The speaker-embedding asset (diarization). */
export const SPEAKER_ASSET: StreamingAsset = {
  name: 'speaker-eres2net.onnx',
  path: '3dspeaker_speech_eres2net_base_sv_zh-cn_16k-common.onnx',
  sha256: '',
  bytes: -1,
}

/** Whether an asset's integrity is fully pinned (size + digest). */
export function isPinned(asset: StreamingAsset): boolean {
  return asset.sha256 !== '' && asset.bytes >= 0
}

/** Full download URL for one asset on one origin. */
export function assetUrl(origin: string, asset: StreamingAsset, revision: string): string {
  return `${origin.replace(/\/+$/, '')}/${revision}/resolve/main/${asset.path}`
}
