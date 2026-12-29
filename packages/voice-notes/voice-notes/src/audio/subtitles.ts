/**
 * Subtitle exports derived from stored segments: SRT / VTT / TXT with the
 * segment timeline (start_ms/end_ms), identical for live and imported
 * recordings. Pure text travels back through the Remote as a string.
 * @module dsh-voice-notes/audio/subtitles
 */

import type { SegmentRow } from '../types.ts'

/** Format `ms` as `HH:MM:SS,mmm` (SRT). */
export function srtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms))
  const h = Math.floor(clamped / 3_600_000)
  const m = Math.floor((clamped % 3_600_000) / 60_000)
  const s = Math.floor((clamped % 60_000) / 1000)
  const milli = clamped % 1000
  const two = (value: number): string => String(value).padStart(2, '0')
  return `${two(h)}:${two(m)}:${two(s)},${String(milli).padStart(3, '0')}`
}

/** Format `ms` as `HH:MM:SS.mmm` (VTT). */
export function vttTimestamp(ms: number): string {
  return srtTimestamp(ms).replace(',', '.')
}

/** Format `ms` as `mm:ss` (TXT line prefix; hours expand to H:MM:SS). */
export function txtTimestamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const two = (value: number): string => String(value).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`
}

/** One subtitle cue derived from a segment. */
interface Cue {
  index: number
  startMs: number
  endMs: number
  text: string
}

/** Normalize segments into ordered cues (stable by seq, then start). */
function cuesOf(segments: readonly SegmentRow[]): Cue[] {
  return [...segments]
    .sort((left, right) => left.seq - right.seq || left.start_ms - right.start_ms)
    .map((segment, index) => ({
      index: index + 1,
      startMs: Math.max(0, segment.start_ms),
      endMs: Math.max(segment.start_ms + 1, segment.end_ms),
      text: segment.text.replace(/\s+/g, ' ').trim(),
    }))
    .filter(cue => cue.text !== '')
}

/** Render WebVTT: header line, blank-line-separated `HH:MM:SS.mmm` cues. */
export function toVtt(segments: readonly SegmentRow[]): string {
  const lines = ['WEBVTT', '']
  for (const cue of cuesOf(segments)) {
    lines.push(`${cue.index}`, `${vttTimestamp(cue.startMs)} --> ${vttTimestamp(cue.endMs)}`, cue.text, '')
  }
  return lines.join('\n')
}

/** Render SubRip: numbered blocks with `HH:MM:SS,mmm` timings. */
export function toSrt(segments: readonly SegmentRow[]): string {
  const lines: string[] = []
  for (const cue of cuesOf(segments)) {
    lines.push(String(cue.index), `${srtTimestamp(cue.startMs)} --> ${srtTimestamp(cue.endMs)}`, cue.text, '')
  }
  return lines.join('\n')
}

/** Render plain text with `mm:ss` prefixes, one utterance per line. */
export function toTxt(segments: readonly SegmentRow[]): string {
  return cuesOf(segments).map(cue => `[${txtTimestamp(cue.startMs)}] ${cue.text}`).join('\n') + (cuesOf(segments).length > 0 ? '\n' : '')
}

/** Supported export formats. */
export type SubtitleFormat = 'srt' | 'vtt' | 'txt'

/** Render one recording's segments in the requested format. */
export function renderSubtitles(segments: readonly SegmentRow[], format: SubtitleFormat): string {
  if (format === 'srt') return toSrt(segments)
  if (format === 'vtt') return toVtt(segments)
  return toTxt(segments)
}

/** File extension per format (`srt` / `vtt` / `txt`). */
export function subtitleExtension(format: SubtitleFormat): string {
  return format
}
