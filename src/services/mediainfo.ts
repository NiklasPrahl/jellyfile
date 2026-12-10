import type { AppConfig, MediaSummary, MediaTrack } from "../types"
import { runCmd } from "./proc"
import { toIso1, uniqueLangs } from "./lang"
import { fmtDuration, humanSize } from "./format"

/**
 * Technical facts about a video file, condensed for display and for the AI prompt.
 * Order: MediaInfo (if installed) → ffprobe → mkvmerge. All parsers are pure functions.
 */

const num = (v: any): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""))
  return Number.isFinite(n) ? n : 0
}

// ── MediaInfo (--Output=JSON) ────────────────────────────────────────────────
export function parseMediainfoJson(json: any): MediaSummary | null {
  const tracks: any[] = json?.media?.track
  if (!Array.isArray(tracks)) return null
  const general = tracks.find((t) => t["@type"] === "General") || {}
  const menu = tracks.find((t) => t["@type"] === "Menu")
  const out: MediaTrack[] = []
  let width = 0, height = 0
  for (const t of tracks) {
    const type = t["@type"]
    if (type === "Video") {
      const w = num(t.Width), h = num(t.Height)
      if (!width) { width = w; height = h }
      out.push({ type: "video", lang: "", codec: String(t.Format || ""), width: w, height: h })
    } else if (type === "Audio") {
      out.push({ type: "audio", lang: toIso1(t.Language), codec: String(t.Format_Commercial_IfAny || t.Format || ""), channels: num(t.Channels) || undefined, title: t.Title })
    } else if (type === "Text") {
      out.push({ type: "subtitle", lang: toIso1(t.Language), codec: String(t.Format || ""), forced: String(t.Forced || "").toLowerCase() === "yes", title: t.Title })
    }
  }
  let chapters = 0
  if (menu?.extra && typeof menu.extra === "object") chapters = Object.keys(menu.extra).filter((k) => k.startsWith("_")).length
  return {
    source: "mediainfo",
    durationSec: num(general.Duration),
    containerTitle: general.Title || general.Movie || undefined,
    chapters,
    width, height,
    tracks: out,
  }
}

// ── ffprobe (-show_format -show_streams -show_chapters) ─────────────────────
export function parseFfprobeJson(json: any): MediaSummary | null {
  if (!json || !Array.isArray(json.streams)) return null
  const out: MediaTrack[] = []
  let width = 0, height = 0
  for (const s of json.streams) {
    const lang = toIso1(s.tags?.language)
    if (s.codec_type === "video") {
      if (s.disposition?.attached_pic) continue
      if (!width) { width = num(s.width); height = num(s.height) }
      out.push({ type: "video", lang: "", codec: String(s.codec_name || ""), width: num(s.width), height: num(s.height) })
    } else if (s.codec_type === "audio") {
      out.push({ type: "audio", lang, codec: String(s.profile && s.codec_name === "dts" ? s.profile : s.codec_name || ""), channels: num(s.channels) || undefined, title: s.tags?.title })
    } else if (s.codec_type === "subtitle") {
      out.push({ type: "subtitle", lang, codec: String(s.codec_name || ""), forced: !!s.disposition?.forced, title: s.tags?.title })
    }
  }
  return {
    source: "ffprobe",
    durationSec: num(json.format?.duration),
    containerTitle: json.format?.tags?.title || json.format?.tags?.TITLE || undefined,
    chapters: Array.isArray(json.chapters) ? json.chapters.length : 0,
    width, height,
    tracks: out,
  }
}

// ── mkvmerge (-J) ───────────────────────────────────────────────────────────
export function parseMkvmergeJson(json: any): MediaSummary | null {
  if (!json || !Array.isArray(json.tracks)) return null
  const out: MediaTrack[] = []
  let width = 0, height = 0
  for (const t of json.tracks) {
    const p = t.properties || {}
    const lang = toIso1(p.language_ietf || p.language)
    if (t.type === "video") {
      const m = String(p.pixel_dimensions || "").match(/(\d+)x(\d+)/)
      const w = m ? parseInt(m[1], 10) : 0, h = m ? parseInt(m[2], 10) : 0
      if (!width) { width = w; height = h }
      out.push({ type: "video", lang: "", codec: String(t.codec || ""), width: w, height: h })
    } else if (t.type === "audio") {
      out.push({ type: "audio", lang, codec: String(t.codec || ""), channels: num(p.audio_channels) || undefined, title: p.track_name })
    } else if (t.type === "subtitles") {
      out.push({ type: "subtitle", lang, codec: String(t.codec || ""), forced: !!p.forced_track, title: p.track_name })
    }
  }
  const chapters = Array.isArray(json.chapters) ? json.chapters.reduce((s: number, c: any) => s + num(c.num_entries), 0) : 0
  return {
    source: "mkvmerge",
    durationSec: num(json.container?.properties?.duration) / 1e9,
    containerTitle: json.container?.properties?.title || undefined,
    chapters,
    width, height,
    tracks: out,
  }
}

export const EMPTY_MEDIA: MediaSummary = { source: "none", durationSec: 0, tracks: [] }

async function tryJson(cmd: string, args: string[]): Promise<any | null> {
  const r = await runCmd(cmd, args, { timeoutMs: 60_000 })
  if (r.error || r.code !== 0 || !r.stdout.trim()) return null
  try { return JSON.parse(r.stdout) } catch { return null }
}

/** Probes a file with the first tool that works. Never throws. */
export async function probeMedia(path: string, config: AppConfig): Promise<MediaSummary> {
  if (config.mediainfoPath) {
    const j = await tryJson(config.mediainfoPath, ["--Output=JSON", path])
    const s = j && parseMediainfoJson(j)
    if (s && (s.durationSec > 0 || s.tracks.length)) return s
  }
  if (config.ffprobePath) {
    const j = await tryJson(config.ffprobePath, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", path])
    const s = j && parseFfprobeJson(j)
    if (s && (s.durationSec > 0 || s.tracks.length)) return s
  }
  if (config.mkvmergePath) {
    const j = await tryJson(config.mkvmergePath, ["-J", path])
    const s = j && parseMkvmergeJson(j)
    if (s && (s.durationSec > 0 || s.tracks.length)) return s
  }
  return { ...EMPTY_MEDIA, tracks: [] }
}

// ── Formatting ──────────────────────────────────────────────────────────────

export function audioLangs(m: MediaSummary): string[] {
  return uniqueLangs(m.tracks.filter((t) => t.type === "audio").map((t) => t.lang))
}

export function subtitleLangs(m: MediaSummary): string[] {
  return uniqueLangs(m.tracks.filter((t) => t.type === "subtitle").map((t) => t.lang))
}

export function resolutionLabel(m: MediaSummary): string {
  if (!m.width || !m.height) return "?"
  if (m.height >= 2000 || m.width >= 3800) return "2160p"
  if (m.height >= 1000 || m.width >= 1900) return "1080p"
  if (m.height >= 700 || m.width >= 1270) return "720p"
  return `${m.height}p`
}

function channelLabel(ch?: number): string {
  if (!ch) return ""
  if (ch === 6) return "5.1"
  if (ch === 8) return "7.1"
  if (ch === 2) return "2.0"
  if (ch === 1) return "1.0"
  return `${ch}ch`
}

/**
 * One line per file for the AI prompt (the "MediaInfo output" the user used to paste
 * into an online assistant, condensed to what helps identifying the episode).
 */
export function describeForPrompt(m: MediaSummary, sizeBytes: number): string {
  const parts: string[] = []
  parts.push(`Laufzeit ${fmtDuration(m.durationSec)} (${Math.round(m.durationSec)} s)`)
  parts.push(humanSize(sizeBytes))
  if (m.width) parts.push(`${m.width}x${m.height}`)
  if (m.chapters) parts.push(`${m.chapters} Kapitel`)
  const audio = m.tracks.filter((t) => t.type === "audio").map((t) => [t.lang || "und", t.codec, channelLabel(t.channels)].filter(Boolean).join(" "))
  if (audio.length) parts.push(`Audio: ${audio.join(", ")}`)
  const subs = m.tracks.filter((t) => t.type === "subtitle").map((t) => (t.lang || "und") + (t.forced ? " (forced)" : ""))
  if (subs.length) parts.push(`Untertitel: ${subs.join(", ")}`)
  if (m.containerTitle) parts.push(`Container-Titel: "${m.containerTitle}"`)
  return parts.join(" | ")
}
