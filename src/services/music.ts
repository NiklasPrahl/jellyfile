import { readdirSync, statSync, existsSync, mkdirSync, copyFileSync } from "node:fs"
import { join, dirname, basename, extname, relative } from "node:path"
import type { AppConfig, MusicTrack } from "../types"
import { runCmd } from "./proc"
import { sanitizeTitle } from "./naming"
import { logError, errMsg } from "./log"

/**
 * EXPERIMENTAL music pipeline: read tags (ffprobe) → fill gaps from folder/file names →
 * copy into {albumartist}/{album} ({year})/{disc}{track} - {title}.ext (Jellyfin music layout).
 * Files are only copied, never modified or overwritten; cover images travel with the album.
 */

export const AUDIO_EXTS = [".flac", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".aiff", ".aif", ".wma", ".ape", ".wv", ".dsf"]
export const COVER_NAMES = ["cover", "folder", "front", "album", "albumart"]
const IMAGE_EXTS = [".jpg", ".jpeg", ".png"]
const MAX_DEPTH = 4

export interface MusicTags {
  artist: string
  albumArtist: string
  album: string
  year: string
  track: number
  trackTotal: number
  disc: number
  discTotal: number
  title: string
  compilation: boolean
}

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })

export function findAudioFiles(dir: string, depth = 0): string[] {
  if (depth > MAX_DEPTH || !existsSync(dir)) return []
  const out: string[] = []
  let entries: string[] = []
  try { entries = readdirSync(dir).sort(natural) } catch { return [] }
  for (const name of entries) {
    if (name.startsWith(".")) continue
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) out.push(...findAudioFiles(p, depth + 1))
    else if (AUDIO_EXTS.includes(extname(name).toLowerCase())) out.push(p)
  }
  return out
}

/** "3/12" → [3, 12]; "03" → [3, 0] */
export function splitNumber(v: unknown): [number, number] {
  const m = String(v ?? "").match(/^\s*(\d+)\s*(?:\/\s*(\d+))?/)
  return m ? [parseInt(m[1], 10), m[2] ? parseInt(m[2], 10) : 0] : [0, 0]
}

/** Tags from `ffprobe -show_format` JSON (keys are case-insensitive, vorbis/id3/mp4 variants). */
export function parseTags(json: any): MusicTags {
  const raw: Record<string, string> = {}
  const add = (tags: any) => { for (const [k, v] of Object.entries(tags || {})) { const key = k.toLowerCase(); if (!(key in raw)) raw[key] = String(v) } }
  add(json?.format?.tags)
  for (const s of json?.streams || []) if (s.codec_type === "audio") add(s.tags)
  const get = (...keys: string[]) => { for (const k of keys) if (raw[k]?.trim()) return raw[k].trim(); return "" }
  const [track, trackTotal0] = splitNumber(get("track", "tracknumber", "trck"))
  const [disc, discTotal0] = splitNumber(get("disc", "discnumber", "tpos"))
  const year = (get("date", "year", "originaldate", "tdrc", "tyer").match(/\d{4}/) || [""])[0]
  return {
    artist: get("artist", "tpe1"),
    albumArtist: get("album_artist", "albumartist", "album artist", "tpe2"),
    album: get("album", "talb"),
    year,
    track,
    trackTotal: trackTotal0 || parseInt(get("tracktotal", "totaltracks"), 10) || 0,
    disc,
    discTotal: discTotal0 || parseInt(get("disctotal", "totaldiscs"), 10) || 0,
    title: get("title", "tit2"),
    compilation: /^(1|true|yes)$/i.test(get("compilation", "tcmp")),
  }
}

/**
 * Guesses from the path: ".../Artist - Album (1999)/CD2/03 - Artist - Title.flac".
 * Only used for fields the tags do not provide.
 */
export function guessFromPath(path: string): Partial<MusicTags> {
  const out: Partial<MusicTags> = {}
  const name = basename(path, extname(path))
  let folder = basename(dirname(path))
  const discMatch = folder.match(/^(?:cd|disc|disk)\s*(\d+)$/i)
  if (discMatch) { out.disc = parseInt(discMatch[1], 10); folder = basename(dirname(dirname(path))) }
  const year = folder.match(/[([](\d{4})[)\]]/)
  if (year) out.year = year[1]
  const folderClean = folder.replace(/\s*[([]\d{4}[)\]]\s*/, " ").trim()
  const fa = folderClean.split(/\s+-\s+/)
  if (fa.length >= 2) { out.albumArtist = fa[0].trim(); out.album = fa.slice(1).join(" - ").trim() }
  else if (folderClean) out.album = folderClean
  const m = name.match(/^(?:(\d)[-.])?(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/)
  if (m) {
    if (m[1]) out.disc = parseInt(m[1], 10)
    out.track = parseInt(m[2], 10)
    const rest = m[3].split(/\s+-\s+/)
    if (rest.length >= 2) { out.artist = rest[0].trim(); out.title = rest.slice(1).join(" - ").trim() }
    else out.title = m[3].trim()
  } else out.title = name
  return out
}

export async function readTags(path: string, config: AppConfig): Promise<MusicTags | null> {
  const r = await runCmd(config.ffprobePath, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path], { timeoutMs: 30_000 })
  if (r.error || r.code !== 0) return null
  try { return parseTags(JSON.parse(r.stdout)) } catch { return null }
}

/** Fills empty tag fields from the path guess and lists the fields that are still missing. */
export function buildTrack(path: string, root: string, tags: MusicTags | null): MusicTrack {
  const g = guessFromPath(path)
  const t = tags
  const pick = <K extends keyof MusicTags>(k: K): MusicTags[K] | undefined => (t && t[k] ? t[k] : (g[k] as MusicTags[K] | undefined))
  const track: MusicTrack = {
    id: crypto.randomUUID(),
    originalPath: path,
    originalName: relative(root, path) || basename(path),
    ext: extname(path).toLowerCase(),
    artist: String(pick("artist") || ""),
    albumArtist: String(t?.albumArtist || (t?.compilation ? "Various Artists" : "") || g.albumArtist || ""),
    album: String(pick("album") || ""),
    year: String(pick("year") || ""),
    track: Number(pick("track") || 0),
    disc: Number(pick("disc") || 0),
    discTotal: t?.discTotal || 0,
    title: String(pick("title") || ""),
    missing: [],
    targetRel: "",
    status: "pending",
  }
  track.missing = missingFields(track)
  return track
}

export function missingFields(t: MusicTrack): string[] {
  const m: string[] = []
  if (!t.albumArtist && !t.artist) m.push("artist")
  if (!t.album) m.push("album")
  if (!t.title) m.push("title")
  if (!t.track) m.push("track")
  if (!t.year) m.push("year")
  return m
}

/** Album key: tracks in one source folder (CD1/CD2 subfolders count as the same album). */
export function albumKey(t: MusicTrack): string {
  const dir = dirname(t.originalPath)
  return /^(?:cd|disc|disk)\s*\d+$/i.test(basename(dir)) ? dirname(dir) : dir
}

/**
 * Album-wide fixes: a common album artist ("Various Artists" when the track artists differ
 * and nothing is tagged), multi-disc detection, and the target path of every track.
 */
export function computeTargets(tracks: MusicTrack[], config: AppConfig): void {
  const albums = new Map<string, MusicTrack[]>()
  for (const t of tracks) {
    const k = albumKey(t)
    if (!albums.has(k)) albums.set(k, [])
    albums.get(k)!.push(t)
  }
  for (const group of albums.values()) {
    if (group.every((t) => !t.albumArtist)) {
      const artists = new Set(group.map((t) => t.artist).filter(Boolean))
      if (artists.size > 1) for (const t of group) t.albumArtist = "Various Artists"
    }
    const discs = new Set(group.map((t) => t.disc || 1))
    const multi = discs.size > 1 || group.some((t) => t.discTotal > 1)
    for (const t of group) {
      t.targetRel = join(musicFolder(t, config), musicFileBase(t, multi, config) + t.ext)
      t.missing = missingFields(t)
    }
  }
}

function fill(pattern: string, tokens: Record<string, string>): string {
  return pattern.replace(/\{(\w+)\}/g, (_, k) => tokens[k.toLowerCase()] ?? "")
}

const clean = (s: string) =>
  sanitizeTitle(s.replace(/\(\s*\)|\[\s*\]/g, "").replace(/\s+-\s*$/g, "").replace(/^\s*-\s+/, "")) || ""

export function musicFolder(t: MusicTrack, config: AppConfig): string {
  const tokens = {
    albumartist: t.albumArtist || t.artist || "Unknown Artist",
    artist: t.artist || t.albumArtist || "Unknown Artist",
    album: t.album || "Unknown Album",
    year: t.year,
  }
  const pattern = config.musicFolderPattern?.includes("{album}") ? config.musicFolderPattern : "{albumartist}/{album} ({year})"
  return pattern.split("/").map((part) => clean(fill(part, tokens))).filter(Boolean).join("/")
}

export function musicFileBase(t: MusicTrack, multiDisc: boolean, config: AppConfig): string {
  const tokens = {
    disc: multiDisc ? `${t.disc || 1}-` : "",
    track: t.track ? String(t.track).padStart(2, "0") : "",
    title: t.title || basename(t.originalPath, extname(t.originalPath)),
    artist: t.artist || t.albumArtist,
  }
  const pattern = config.musicFilePattern?.includes("{title}") ? config.musicFilePattern : "{disc}{track} - {title}"
  // "{disc}{track} - {title}" without a track number must not start with " - "
  return clean(fill(pattern, tokens).replace(/^-?\s*-\s+/, "")) || clean(tokens.title)
}

export async function scanMusic(dir: string, config: AppConfig, onProgress?: (i: number, n: number) => void): Promise<MusicTrack[]> {
  const files = findAudioFiles(dir)
  const tracks: MusicTrack[] = []
  for (let i = 0; i < files.length; i++) {
    onProgress?.(i + 1, files.length)
    tracks.push(buildTrack(files[i], dir, await readTags(files[i], config)))
  }
  computeTargets(tracks, config)
  return tracks
}

/** Two source files that would end up at the same target. */
export function findMusicConflicts(tracks: MusicTrack[]): Map<string, MusicTrack[]> {
  const by = new Map<string, MusicTrack[]>()
  for (const t of tracks) {
    if (t.status === "skipped") continue
    const k = t.targetRel.normalize("NFC").toLowerCase()
    if (!by.has(k)) by.set(k, [])
    by.get(k)!.push(t)
  }
  for (const [k, v] of by) if (v.length < 2) by.delete(k)
  return by
}

function findCover(dir: string): string | null {
  let entries: string[] = []
  try { entries = readdirSync(dir) } catch { return null }
  for (const want of COVER_NAMES) {
    const hit = entries.find((e) => basename(e, extname(e)).toLowerCase() === want && IMAGE_EXTS.includes(extname(e).toLowerCase()))
    if (hit) return join(dir, hit)
  }
  return null
}

/** Copies all non-skipped tracks; existing targets are left alone ("exists" = done). */
export async function runMusicCopy(
  tracks: MusicTrack[], config: AppConfig, onUpdate: (idx: number) => void,
): Promise<void> {
  const out = config.musicOutputDir
  const coversDone = new Set<string>()
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i]
    if (t.status === "skipped" || t.status === "done") continue
    t.status = "organizing"
    onUpdate(i)
    try {
      const dest = join(out, t.targetRel)
      mkdirSync(dirname(dest), { recursive: true })
      if (existsSync(dest)) {
        t.error = "already exists – not overwritten"
      } else {
        copyFileSync(t.originalPath, dest)
      }
      const albumDir = dirname(dest)
      if (!coversDone.has(albumDir)) {
        coversDone.add(albumDir)
        const cover = findCover(dirname(t.originalPath)) || findCover(albumKey(t))
        if (cover) {
          const target = join(albumDir, "cover" + extname(cover).toLowerCase().replace(".jpeg", ".jpg"))
          if (!existsSync(target)) copyFileSync(cover, target)
        }
      }
      t.status = "done"
    } catch (e) {
      t.status = "error"
      t.error = errMsg(e)
      logError(e, `Music: ${t.originalPath}`)
    }
    onUpdate(i)
    await new Promise((r) => setTimeout(r, 0))
  }
}
