import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AppConfig, MovieFile } from "../types"
import { TMDB_IMAGE_BASE as IMAGE_BASE, TMDB_ATTRIBUTION, tmdbGet, fold, yearOf, sleep, tmdbLanguage } from "./tmdb"

export { TMDB_ATTRIBUTION }

/**
 * TMDB integration: matches movies and downloads the selected poster unchanged
 * as "poster.<ext>" into the movie folder. Never overwrites an existing poster.
 *
 * NOTE (TMDB API terms): TMDB data is only used here for IDs and artwork. It must never be
 * passed to the LLM prompts. Attribution: see TMDB_ATTRIBUTION (shown in the app and README).
 */

const DEFAULT_LANGS = ["de", "en", "null"]

interface TmdbCandidate {
  id: number
  title: string
  original_title?: string
  release_date?: string
  popularity?: number
  poster_path?: string | null
}

/** Picks the best search hit. Requires a title match; if a year is known it must be within +-1. */
export function pickBest(cands: TmdbCandidate[], title: string, year: string): TmdbCandidate | null {
  const q = fold(title)
  if (!q) return null
  const wantYear = /^\d{4}$/.test(year) ? parseInt(year, 10) : null
  let best: TmdbCandidate | null = null
  let bestScore = 0

  for (const c of cands) {
    const names = [c.title, c.original_title].filter(Boolean).map((n) => fold(n as string))
    const exact = names.some((n) => n === q)
    const partial = names.some((n) => n.length >= 4 && q.length >= 4 && (n.includes(q) || q.includes(n)))
    if (!exact && !partial) continue

    const cy = parseInt(yearOf(c.release_date), 10)
    const dy = wantYear !== null && !isNaN(cy) ? Math.abs(cy - wantYear) : null
    if (wantYear !== null && (dy === null || dy > 1)) continue

    let score = exact ? 100 : 60
    if (dy === 0) score += 30
    else if (dy === 1) score += 10
    score += Math.min(c.popularity || 0, 100) / 10
    if (score > bestScore) { best = c; bestScore = score }
  }
  return best
}

export async function matchMovie(m: MovieFile, config: AppConfig): Promise<boolean> {
  m.tmdbChecked = true
  m.tmdbId = undefined; m.tmdbTitle = undefined; m.tmdbYear = undefined; m.tmdbPoster = undefined
  if (!config.tmdbApiKey || !m.resolvedTitle) return false

  const year = /^\d{4}$/.test(m.resolvedYear) ? m.resolvedYear : ""
  const base: Record<string, string> = { query: m.resolvedTitle, language: tmdbLanguage(config.metadataLanguage || "de"), include_adult: "false" }

  let results: TmdbCandidate[] = (await tmdbGet("/search/movie", year ? { ...base, year } : base, config.tmdbApiKey)).results || []
  let best = pickBest(results, m.resolvedTitle, year)
  if (!best && year) {
    results = (await tmdbGet("/search/movie", base, config.tmdbApiKey)).results || []
    best = pickBest(results, m.resolvedTitle, year)
  }
  if (!best) return false

  m.tmdbId = best.id
  m.tmdbTitle = best.title
  m.tmdbYear = yearOf(best.release_date)
  m.tmdbPoster = best.poster_path || undefined
  return true
}

/** Matches all movies sequentially (polite to the API). Auth errors abort, other errors are skipped. */
export async function matchTmdb(
  movies: MovieFile[],
  config: AppConfig,
  onProgress?: (i: number, total: number) => void
): Promise<void> {
  if (!config.tmdbApiKey) return
  const todo = movies.filter((m) => m.status !== "error" && !m.tmdbChecked)
  for (let i = 0; i < todo.length; i++) {
    try {
      await matchMovie(todo[i], config)
    } catch (err) {
      if (err instanceof Error && err.message.includes("401")) throw err
      todo[i].tmdbChecked = true
    }
    onProgress?.(i + 1, todo.length)
    await sleep(120)
  }
}

export function parseLanguages(raw: string): string[] {
  const langs = (raw || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  return langs.length ? langs : DEFAULT_LANGS
}

/** Poster choice: first language in the list that has posters; inside a language best rated wins. */
export function pickPoster(posters: any[], langs: string[]): any | null {
  const rank = (a: any, b: any) =>
    (b.vote_average || 0) - (a.vote_average || 0) ||
    (b.vote_count || 0) - (a.vote_count || 0) ||
    (b.width || 0) - (a.width || 0)

  for (const l of langs) {
    const code = l === "null" ? null : l
    const group = posters.filter((p) => (p.iso_639_1 ?? null) === code)
    if (group.length) return [...group].sort(rank)[0]
  }
  return posters.length ? [...posters].sort(rank)[0] : null
}

/**
 * Backdrop choice: "No Language" (iso_639_1: null / textless) is preferred
 * because backdrops look cleanest without burned-in text. Falls back to
 * language-specific backdrops if no textless backdrop exists.
 */
export function pickBackdrop(backdrops: any[], langs: string[] = DEFAULT_LANGS): any | null {
  const backdropLangs = ["null", ...langs.filter((l) => l !== "null")]
  return pickPoster(backdrops, backdropLangs)
}

export function sniffImageExt(buf: Uint8Array): string | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg"
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png"
  if (buf.length > 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "webp"
  return null
}

export function hasPoster(dir: string): boolean {
  if (!existsSync(dir)) return false
  return readdirSync(dir).some((f) => /^poster\.(jpe?g|png|webp)$/i.test(f))
}

export function hasBackdrop(dir: string): boolean {
  if (!existsSync(dir)) return false
  return readdirSync(dir).some((f) => /^(backdrop|fanart)\.(jpe?g|png|webp)$/i.test(f))
}

export function hasLogo(dir: string): boolean {
  if (!existsSync(dir)) return false
  return readdirSync(dir).some((f) => /^(logo|clearlogo)\.(jpe?g|png|webp|svg)$/i.test(f))
}

/** Landscape = Jellyfin "Thumb" image (16:9 card, usually with title). */
export function hasLandscape(dir: string): boolean {
  if (!existsSync(dir)) return false
  return readdirSync(dir).some((f) => /^(landscape|thumb)\.(jpe?g|png|webp)$/i.test(f))
}

// ── fanart.tv ────────────────────────────────────────────────────────────────

const FANART_API = "https://webservice.fanart.tv/v3"

export type ArtworkKind = "movie" | "tv"

/** fanart.tv section names per media kind. */
const FANART_KEYS = {
  movie: { poster: ["movieposter"], background: ["moviebackground"], logo: ["hdmovielogo", "movielogo"], thumb: ["moviethumb"] },
  tv: { poster: ["tvposter"], background: ["showbackground"], logo: ["hdtvlogo", "clearlogo"], thumb: ["tvthumb"] },
} as const

export interface FanartImage {
  id?: string
  url: string
  lang?: string
  likes?: string | number
}

/**
 * fanart.tv images. Movies are looked up by TMDB ID, TV shows by TheTVDB ID (fanart.tv has no
 * TMDB lookup for shows). Returns null if the title is unknown there or the request fails.
 */
export async function fetchFanart(id: number, apiKey: string, kind: ArtworkKind = "movie"): Promise<Record<string, FanartImage[]> | null> {
  if (!apiKey || !id) return null
  try {
    const res = await fetch(`${FANART_API}/${kind === "tv" ? "tv" : "movies"}/${id}?api_key=${encodeURIComponent(apiKey)}`, {
      headers: { Accept: "application/json" },
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/**
 * Picks a fanart.tv image by language preference. fanart.tv marks images without
 * text as lang "00" (older entries: ""), which maps to our "null" language.
 * Inside a language the most liked image wins; falls back to any image.
 */
export function pickFanart(images: FanartImage[] | undefined, langs: string[]): FanartImage | null {
  const list = (images || []).filter((i) => i?.url)
  if (!list.length) return null
  const rank = (a: FanartImage, b: FanartImage) => Number(b.likes || 0) - Number(a.likes || 0)
  for (const l of langs) {
    const codes = l === "null" ? ["00", ""] : [l]
    const group = list.filter((i) => codes.includes(i.lang ?? ""))
    if (group.length) return [...group].sort(rank)[0]
  }
  return [...list].sort(rank)[0]
}

function tmdbUrl(path?: string | null): string | null {
  return path ? `${IMAGE_BASE}${path}` : null
}

/**
 * Chooses the image URL for each artwork kind. Pure function (testable):
 * - poster:    TMDB by language → search poster → fanart.tv
 * - backdrop:  TMDB textless → fanart.tv background (textless preferred) → TMDB with text
 * - logo:      TMDB by language → fanart.tv HD logo → fanart.tv logo
 * - landscape: fanart.tv thumb → TMDB backdrop with text (a title card, like a landscape)
 */
export function chooseArtworkUrls(
  tmdb: any,
  fanart: Record<string, FanartImage[]> | null,
  langs: string[],
  searchPoster?: string,
  kind: ArtworkKind = "movie"
): { poster: string | null; backdrop: string | null; logo: string | null; landscape: string | null } {
  const fk = FANART_KEYS[kind]
  const fan = (keys: readonly string[], l: string[]) => {
    for (const k of keys) {
      const hit = pickFanart(fanart?.[k], l)
      if (hit) return hit.url
    }
    return null
  }
  const textLangs = langs.filter((l) => l !== "null")
  const backdrops: any[] = tmdb?.backdrops || []
  const textless = backdrops.filter((b) => (b.iso_639_1 ?? null) === null)
  const withText = backdrops.filter((b) => (b.iso_639_1 ?? null) !== null)

  const poster =
    tmdbUrl(pickPoster(tmdb?.posters || [], langs)?.file_path || searchPoster) ||
    fan(fk.poster, langs) || null

  const backdrop =
    tmdbUrl(pickPoster(textless, ["null"])?.file_path) ||
    fan(fk.background, ["null", ...textLangs]) ||
    tmdbUrl(pickBackdrop(backdrops, langs)?.file_path) || null

  const logo =
    tmdbUrl(pickPoster(tmdb?.logos || [], langs)?.file_path) ||
    fan(fk.logo, langs) || null

  const landscape =
    fan(fk.thumb, langs) ||
    (withText.length ? tmdbUrl(pickPoster(withText, textLangs)?.file_path) : null) || null

  return { poster, backdrop, logo, landscape }
}

export interface PosterResult {
  ok: boolean
  skipped?: boolean
  file?: string
  reason?: string
}

export interface ArtworkResult {
  ok: boolean
  skipped?: boolean
  poster?: string
  backdrop?: string
  logo?: string
  landscape?: string
  reason?: string
}

export async function downloadSingleImage(
  pathOrUrl: string,
  baseName: string,
  dir: string
): Promise<{ ok: boolean; file?: string; reason?: string }> {
  try {
    const res = await fetch(/^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${IMAGE_BASE}${pathOrUrl}`)
    if (!res.ok) return { ok: false, reason: `download failed (${res.status})` }
    const buf = new Uint8Array(await res.arrayBuffer())
    const ext = sniffImageExt(buf)
    if (!ext) return { ok: false, reason: "downloaded file is not a known image format" }

    const file = join(dir, `${baseName}.${ext}`)
    writeFileSync(file, buf, { flag: "wx" })
    return { ok: true, file }
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      return { ok: true, reason: "already exists" }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Downloads all primary artwork for Jellyfin:
 * - poster.<ext>
 * - backdrop.<ext> (background, textless preferred)
 * - logo.<ext> (clearlogo / title treatment)
 * - landscape.<ext> (Jellyfin "Thumb": 16:9 card with title)
 * Sources: TMDB first; fanart.tv (if a key is set) for textless backdrops,
 * landscapes and whatever TMDB lacks. Never overwrites existing images.
 */
export async function downloadArtwork(
  m: MovieFile,
  dir: string,
  config: AppConfig
): Promise<ArtworkResult> {
  if (!config.tmdbApiKey) return { ok: false, reason: "no TMDB API key" }
  if (!m.tmdbId) return { ok: false, reason: "no TMDB match" }
  return downloadArtworkFor({ kind: "movie", tmdbId: m.tmdbId, fanartId: m.tmdbId, searchPoster: m.tmdbPoster }, dir, config)
}

export interface ArtworkTarget {
  kind: ArtworkKind
  tmdbId: number
  /** ID used for fanart.tv: TMDB ID for movies, TheTVDB ID for shows (optional). */
  fanartId?: number
  /** poster_path from the search result, used if the images endpoint has no poster */
  searchPoster?: string
}

/** Shared artwork download for movies and TV shows (poster, backdrop, logo, landscape). */
export async function downloadArtworkFor(target: ArtworkTarget, dir: string, config: AppConfig): Promise<ArtworkResult> {
  if (!config.tmdbApiKey) return { ok: false, reason: "no TMDB API key" }
  const need = {
    poster: !hasPoster(dir),
    backdrop: !hasBackdrop(dir),
    logo: !hasLogo(dir),
    landscape: !hasLandscape(dir),
  }
  if (!Object.values(need).some(Boolean)) {
    return { ok: true, skipped: true, reason: "all artwork already exists" }
  }

  const langs = parseLanguages(config.posterLanguages)
  const reqLangs = Array.from(new Set([...langs, "null"]))
  const tmdb = await tmdbGet(
    `/${target.kind === "tv" ? "tv" : "movie"}/${target.tmdbId}/images`,
    { include_image_language: reqLangs.join(",") },
    config.tmdbApiKey
  )

  // fanart.tv only when it can add something: a landscape, a textless backdrop TMDB lacks, or any gap
  let fanart: Record<string, FanartImage[]> | null = null
  if (config.fanartApiKey && target.fanartId) {
    const tmdbOnly = chooseArtworkUrls(tmdb, null, langs, target.searchPoster, target.kind)
    const tmdbHasTextless = (tmdb.backdrops || []).some((b: any) => (b.iso_639_1 ?? null) === null)
    const gap =
      need.landscape ||
      (need.backdrop && !tmdbHasTextless) ||
      (need.poster && !tmdbOnly.poster) ||
      (need.logo && !tmdbOnly.logo)
    if (gap) fanart = await fetchFanart(target.fanartId, config.fanartApiKey, target.kind)
  }

  const urls = chooseArtworkUrls(tmdb, fanart, langs, target.searchPoster, target.kind)
  const result: ArtworkResult = { ok: true }
  for (const kind of ["poster", "backdrop", "logo", "landscape"] as const) {
    const url = urls[kind]
    if (!need[kind] || !url) continue
    // never store the exact same image twice (landscape fallback vs. backdrop)
    if (kind === "landscape" && url === urls.backdrop) continue
    const dl = await downloadSingleImage(url, kind, dir)
    if (dl.ok && dl.file) result[kind] = dl.file
  }
  return result
}

export async function downloadPoster(m: MovieFile, dir: string, config: AppConfig): Promise<PosterResult> {
  if (!config.tmdbApiKey) return { ok: false, reason: "no TMDB API key" }
  if (!m.tmdbId) return { ok: false, reason: "no TMDB match" }
  if (hasPoster(dir)) return { ok: true, skipped: true, reason: "poster already exists" }

  const langs = parseLanguages(config.posterLanguages)
  const data = await tmdbGet(
    `/movie/${m.tmdbId}/images`,
    { include_image_language: langs.join(",") },
    config.tmdbApiKey
  )
  const chosen = pickPoster(data.posters || [], langs)
  const path: string | undefined = chosen?.file_path || m.tmdbPoster
  if (!path) return { ok: false, reason: "TMDB has no poster for this movie" }

  const dl = await downloadSingleImage(path, "poster", dir)
  if (!dl.ok) return { ok: false, reason: dl.reason }
  return { ok: true, file: dl.file }
}

