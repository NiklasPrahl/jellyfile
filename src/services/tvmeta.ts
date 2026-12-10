import type { AppConfig, EpisodeFile, ShowInfo } from "../types"
import { tmdbGet, fold, yearOf, tmdbLanguage } from "./tmdb"
import { sanitizeTitle } from "./naming"

/**
 * TMDB lookups for TV shows: match the show, load season data, cross-check the
 * AI's episode assignment (episode exists? runtime plausible?).
 * TMDB data is never sent to the LLM.
 */

interface ShowCandidate {
  id: number
  name: string
  original_name?: string
  first_air_date?: string
  popularity?: number
  poster_path?: string | null
}

export function pickBestShow(cands: ShowCandidate[], title: string, year: string, originalTitle = ""): ShowCandidate | null {
  const qs = [fold(title), fold(originalTitle)].filter(Boolean)
  if (!qs.length) return null
  const wantYear = /^\d{4}$/.test(year) ? parseInt(year, 10) : null
  let best: ShowCandidate | null = null
  let bestScore = 0
  for (const c of cands) {
    const names = [c.name, c.original_name].filter(Boolean).map((n) => fold(n as string))
    const exact = names.some((n) => qs.includes(n))
    const partial = names.some((n) => qs.some((q) => n.length >= 4 && q.length >= 4 && (n.includes(q) || q.includes(n))))
    if (!exact && !partial) continue
    const cy = parseInt(yearOf(c.first_air_date), 10)
    const dy = wantYear !== null && !isNaN(cy) ? Math.abs(cy - wantYear) : null
    if (wantYear !== null && dy !== null && dy > 1) continue
    let score = exact ? 100 : 60
    if (dy === 0) score += 30
    else if (dy === 1) score += 10
    score += Math.min(c.popularity || 0, 100) / 10
    if (score > bestScore) { best = c; bestScore = score }
  }
  return best
}

export async function matchShow(show: ShowInfo, config: AppConfig): Promise<boolean> {
  show.tmdbChecked = true
  show.tmdbId = undefined; show.tmdbName = undefined; show.tmdbYear = undefined; show.tvdbId = undefined; show.tmdbPoster = undefined
  if (!config.tmdbApiKey || !show.title) return false
  const language = tmdbLanguage(config.metadataLanguage)
  const year = /^\d{4}$/.test(show.year) ? show.year : ""
  const base = { query: show.title, language, include_adult: "false" }
  let results: ShowCandidate[] = (await tmdbGet("/search/tv", year ? { ...base, first_air_date_year: year } : base, config.tmdbApiKey)).results || []
  let best = pickBestShow(results, show.title, year, show.originalTitle)
  if (!best && year) {
    results = (await tmdbGet("/search/tv", base, config.tmdbApiKey)).results || []
    best = pickBestShow(results, show.title, year, show.originalTitle)
  }
  if (!best && show.originalTitle && show.originalTitle !== show.title) {
    results = (await tmdbGet("/search/tv", { ...base, query: show.originalTitle }, config.tmdbApiKey)).results || []
    best = pickBestShow(results, show.title, year, show.originalTitle)
  }
  if (!best) return false
  show.tmdbId = best.id
  show.tmdbName = best.name
  show.tmdbYear = yearOf(best.first_air_date)
  show.tmdbPoster = best.poster_path || undefined
  try {
    const ext = await tmdbGet(`/tv/${best.id}/external_ids`, {}, config.tmdbApiKey)
    if (ext?.tvdb_id) show.tvdbId = Number(ext.tvdb_id)
  } catch {}
  return true
}

export interface TmdbEpisode {
  id: number
  episode_number: number
  season_number: number
  name: string
  overview?: string
  air_date?: string
  runtime?: number | null
  still_path?: string | null
  vote_average?: number
  crew?: { job?: string; department?: string; name: string }[]
  guest_stars?: { name: string; character?: string }[]
}

/** Caches season data per show/season/language for one session. */
export class SeasonCache {
  private cache = new Map<string, Promise<TmdbEpisode[]>>()
  constructor(private config: AppConfig) {}
  get(tmdbId: number, season: number): Promise<TmdbEpisode[]> {
    const language = tmdbLanguage(this.config.metadataLanguage)
    const key = `${tmdbId}/${season}/${language}`
    let p = this.cache.get(key)
    if (!p) {
      p = tmdbGet(`/tv/${tmdbId}/season/${season}`, { language }, this.config.tmdbApiKey)
        .then((d: any) => (d?.episodes || []) as TmdbEpisode[])
        .catch(() => [] as TmdbEpisode[])
      this.cache.set(key, p)
    }
    return p
  }
}

const GENERIC_TITLE = /^(episode|folge|episodio|épisode|aflevering|odcinek)\s*\d+$/i

/** Runtime check: file duration vs. TMDB runtime (sum for multi-episode files). */
export function runtimePlausible(fileSec: number, tmdbMinutes: number): boolean {
  if (!fileSec || !tmdbMinutes) return true
  const fileMin = fileSec / 60
  return Math.abs(fileMin - tmdbMinutes) <= Math.max(4, tmdbMinutes * 0.15)
}

/**
 * Cross-checks every assigned episode with TMDB and fills tmdb* fields.
 * With "Prefer TMDB episode titles" the TMDB title replaces the AI title unless the user edited it.
 */
export async function verifyEpisodes(episodes: EpisodeFile[], show: ShowInfo, config: AppConfig, cache = new SeasonCache(config)): Promise<void> {
  for (const ep of episodes) {
    ep.tmdbEpisodeName = undefined; ep.tmdbRuntime = undefined; ep.tmdbAirDate = undefined; ep.tmdbStill = undefined; ep.tmdbCheck = undefined
    if (!show.tmdbId || ep.skip || ep.season === undefined || ep.episode === undefined) continue
    const season = await cache.get(show.tmdbId, ep.season)
    const last = ep.episodeEnd ?? ep.episode
    const hits: TmdbEpisode[] = []
    for (let n = ep.episode; n <= last; n++) {
      const hit = season.find((e) => e.episode_number === n)
      if (hit) hits.push(hit)
    }
    if (hits.length !== last - ep.episode + 1) { ep.tmdbCheck = "missing"; continue }
    const names = hits.map((h) => h.name).filter(Boolean)
    ep.tmdbEpisodeName = names.join(" + ")
    const runtimes = hits.map((h) => h.runtime || 0)
    ep.tmdbRuntime = runtimes.every((r) => r > 0) ? runtimes.reduce((a, b) => a + b, 0) : undefined
    ep.tmdbAirDate = hits[0].air_date || undefined
    ep.tmdbStill = hits[0].still_path || undefined
    ep.tmdbCheck = ep.tmdbRuntime && !runtimePlausible(ep.media.durationSec, ep.tmdbRuntime) ? "runtime" : "ok"
    if (config.tvPreferTmdbTitles === "on" && !ep.titleEdited && names.length && !names.some((n) => GENERIC_TITLE.test(n.trim()))) {
      ep.episodeTitle = sanitizeTitle(ep.tmdbEpisodeName)
    }
  }
}

/** Show details for tvshow.nfo. */
export async function fetchShowDetails(tmdbId: number, config: AppConfig): Promise<any> {
  return tmdbGet(`/tv/${tmdbId}`, { language: tmdbLanguage(config.metadataLanguage), append_to_response: "credits,external_ids,content_ratings" }, config.tmdbApiKey)
}

/** Season posters for "Season XX/poster.<ext>". */
export async function fetchSeasonImages(tmdbId: number, season: number, config: AppConfig): Promise<any> {
  return tmdbGet(`/tv/${tmdbId}/season/${season}/images`, { include_image_language: `${config.metadataLanguage || "de"},en,null` }, config.tmdbApiKey)
}
