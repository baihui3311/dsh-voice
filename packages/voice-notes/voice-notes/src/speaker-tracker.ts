/**
 * Online speaker diarization by nearest centroid (phase-6 说话人分离):
 * each session keeps a centroid table; a new utterance's embedding joins
 * the centroid whose cosine similarity clears the threshold (centroid
 * updates as a running mean, re-normalized), otherwise opens a new speaker.
 * Labels are 1-based session-scoped indexes — the client renders them as
 * 「说话人 1/2/…」. Disabled sessions never construct a tracker and their
 * segments keep speaker = NULL.
 * @module dsh-voice-notes/speaker-tracker
 */

/** Cosine similarity below which an embedding opens a new speaker. */
export const DEFAULT_SPEAKER_THRESHOLD = 0.7

/** One speaker's running centroid. */
interface Centroid {
  label: number
  vector: Float32Array
  /** How many utterances contributed (running-mean weight). */
  count: number
}

/** Cosine similarity of two L2-normalized vectors. */
function cosine(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length)
  let dot = 0
  let normL = 0
  let normR = 0
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    dot += l * r
    normL += l * l
    normR += r * r
  }
  const denom = Math.sqrt(normL * normR)
  return denom === 0 ? 0 : dot / denom
}

/** Online nearest-centroid speaker assigner for one session. */
export class SpeakerTracker {
  private readonly centroids: Centroid[] = []

  constructor(readonly threshold: number = DEFAULT_SPEAKER_THRESHOLD) {}

  /** Speakers opened so far (1..n). */
  get count(): number {
    return this.centroids.length
  }

  /**
   * Assign one utterance embedding.
   * @param embedding - L2-normalized embedding (short vectors are normalized here defensively).
   * @returns the 1-based speaker label.
   */
  assign(embedding: Float32Array): number {
    let norm = 0
    for (const value of embedding) norm += value * value
    norm = Math.sqrt(norm)
    const vector = norm > 0
      ? Float32Array.from(embedding, value => value / norm)
      : embedding
    let best: Centroid | undefined
    let bestScore = -1
    for (const centroid of this.centroids) {
      const score = cosine(vector, centroid.vector)
      if (score > bestScore) {
        bestScore = score
        best = centroid
      }
    }
    if (best !== undefined && bestScore >= this.threshold) {
      // Running-mean centroid, re-normalized so cosine stays comparable.
      const next = new Float32Array(best.vector.length)
      for (let i = 0; i < next.length; i++) {
        next[i] = (best.vector[i] ?? 0) * best.count + (vector[i] ?? 0)
      }
      let n = 0
      for (const value of next) n += value * value
      n = Math.sqrt(n) || 1
      for (let i = 0; i < next.length; i++) next[i] = (next[i] ?? 0) / n
      best.vector = next
      best.count += 1
      return best.label
    }
    const label = this.centroids.length + 1
    this.centroids.push({ label, vector: Float32Array.from(vector), count: 1 })
    return label
  }
}
