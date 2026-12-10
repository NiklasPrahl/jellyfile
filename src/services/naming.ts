import type { AppConfig, MediaFormat, MovieFile, ShowInfo, EpisodeFile } from "../types"

/**
 * Central place for all file/folder naming rules (Jellyfin-compatible).
 *
 * Rules implemented here:
 *  - Characters that are illegal on SMB/Windows/Jellyfin (< > : " / \ | ? *) never end up in names.
 *    A colon becomes " - " ("Star Wars: Episode IV" -> "Star Wars - Episode IV").
 *  - Names never end with a space or dot and never contain double spaces.
 *  - Every video file starts exactly with the folder name (incl. year and optional {tmdb-ID}),
 *    followed by " - [Tag]". This is required by Jellyfin for multiple versions of one movie.
 *  - The tag is the media format ("DVD", "Blu-ray", "Blu-ray-4K"). MP4 files get "-MP4" appended
 *    ("Blu-ray-MP4", "Blu-ray-4K-MP4") so that versions can be told apart in Jellyfin.
 *  - All names are Unicode-normalized (NFC) so that folder and file names always match
 *    byte for byte (macOS/SMB can otherwise mix NFC and NFD).
 */

const ILLEGAL = /[<>"\/\\|?*]/g

export function sanitizeTitle(raw: string): string {
  return (raw || "")
    .normalize("NFC")
    .replace(/\s*:\s*/g, " - ")
    .replace(ILLEGAL, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[\s.]+$/, "")
    .trim()
}

export function formatTag(format: MediaFormat, ext: string): string {
  return ext.replace(/^\./, "").toLowerCase() === "mp4" ? `${format}-MP4` : format
}

export function tmdbToken(m: MovieFile): string {
  return m.tmdbId ? `{tmdb-${m.tmdbId}}` : ""
}

/** If "TMDB ID in names" is on and the pattern has no {tmdb} yet, insert it at the right place. */
function withId(pattern: string, kind: "folder" | "file", config: AppConfig): string {
  if (pattern.includes("{tmdb}")) return pattern
  if (config.tmdbIdInFolder !== "on") return pattern
  if (kind === "folder") return `${pattern} {tmdb}`
  const i = pattern.indexOf(" - [")
  return i >= 0 ? `${pattern.slice(0, i)} {tmdb}${pattern.slice(i)}` : `${pattern} {tmdb}`
}

function render(pattern: string, m: MovieFile, tag: string): string {
  return pattern
    .replaceAll("{title}", sanitizeTitle(m.resolvedTitle))
    .replaceAll("{year}", (m.resolvedYear || "").trim())
    .replaceAll("{format}", tag)
    .replaceAll("{tmdb}", tmdbToken(m))
    .replace(/\s*\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .normalize("NFC")
}

export function folderName(m: MovieFile, config: AppConfig): string {
  const pattern = config.folderPattern || "{title} ({year})"
  return render(withId(pattern, "folder", config), m, m.confirmedFormat)
}

/** File name without extension, e.g. "Film (2020) - [Blu-ray-4K-MP4]" */
export function fileBase(m: MovieFile, ext: string, config: AppConfig): string {
  const pattern = config.filePattern || "{title} ({year}) - [{format}]"
  return render(withId(pattern, "file", config), m, formatTag(m.confirmedFormat, ext))
}

export function fileName(m: MovieFile, ext: string, config: AppConfig): string {
  return `${fileBase(m, ext, config)}.${ext.replace(/^\./, "")}`
}

/** Sanity check: Jellyfin needs "<folder name> - ..." as the start of every video file name. */
export function startsWithFolder(m: MovieFile, config: AppConfig): boolean {
  return fileBase(m, "mkv", config).startsWith(folderName(m, config))
}

// ── TV shows ─────────────────────────────────────────────────────────────────
//
// Jellyfin layout:
//   Show (2008)/Season 01/Show (2008) S01E03 - Title - [Blu-ray].mkv
//   multi-episode files: S01E03-E04; specials: Season 00
// Episode files must contain S{season}E{episode}; season folders must contain {season}.

export const DEFAULT_TV_FOLDER = "{show} ({year})"
export const DEFAULT_TV_SEASON = "Season {season}"
export const DEFAULT_TV_EPISODE = "{show} ({year}) S{season}E{episode} - {title} - [{format}]"

export const pad2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, "0")

/** "S01E03" or "S01E03-E04" */
export function episodeCode(season?: number, episode?: number, episodeEnd?: number): string {
  if (season === undefined || episode === undefined) return "S??E??"
  const end = episodeEnd !== undefined && episodeEnd > episode ? `-E${pad2(episodeEnd)}` : ""
  return `S${pad2(season)}E${pad2(episode)}${end}`
}

/**
 * Parses user input for an episode: "S01E03", "s1e3", "1x03", "1 3", "1.3", "S01E03-E04", "1x03-04".
 * A bare number keeps the given season ("5" -> episode 5).
 */
export function parseEpisodeInput(raw: string, currentSeason?: number): { season: number; episode: number; episodeEnd?: number } | null {
  const v = (raw || "").trim().toLowerCase()
  let m = v.match(/^s?(\d{1,3})\s*[ex.\s]\s*(\d{1,4})(?:\s*-\s*e?(\d{1,4}))?$/)
  if (m) {
    const season = parseInt(m[1], 10), episode = parseInt(m[2], 10)
    const end = m[3] ? parseInt(m[3], 10) : undefined
    return { season, episode, episodeEnd: end !== undefined && end > episode ? end : undefined }
  }
  m = v.match(/^e?(\d{1,4})(?:\s*-\s*e?(\d{1,4}))?$/)
  if (m && currentSeason !== undefined) {
    const episode = parseInt(m[1], 10)
    const end = m[2] ? parseInt(m[2], 10) : undefined
    return { season: currentSeason, episode, episodeEnd: end !== undefined && end > episode ? end : undefined }
  }
  return null
}

function cleanupName(s: string): string {
  return s
    .replace(/\s*\(\s*\)/g, "")
    .replace(/\s*\[\s*\]/g, "")
    .replace(/(\s-\s*)+(?=\s-\s|$)/g, "")
    .replace(/\s+-\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .normalize("NFC")
}

function showToken(show: ShowInfo): string {
  return show.tmdbId ? `{tmdb-${show.tmdbId}}` : ""
}

export function showFolderName(show: ShowInfo, config: AppConfig): string {
  let pattern = config.tvFolderPattern || DEFAULT_TV_FOLDER
  if (!pattern.includes("{show}")) pattern = DEFAULT_TV_FOLDER
  if (config.tmdbIdInFolder === "on" && !pattern.includes("{tmdb}")) pattern = `${pattern} {tmdb}`
  return cleanupName(pattern
    .replaceAll("{show}", sanitizeTitle(show.title))
    .replaceAll("{year}", (show.year || "").trim())
    .replaceAll("{tmdb}", showToken(show)))
}

export function seasonFolderName(season: number, config: AppConfig): string {
  let pattern = config.tvSeasonPattern || DEFAULT_TV_SEASON
  if (!pattern.includes("{season}")) pattern = DEFAULT_TV_SEASON
  return cleanupName(pattern.replaceAll("{season}", pad2(season)))
}

/** Episode file name without extension. */
export function episodeFileBase(show: ShowInfo, ep: EpisodeFile, ext: string, config: AppConfig): string {
  let pattern = config.tvEpisodePattern || DEFAULT_TV_EPISODE
  if (!pattern.includes("{season}") || !pattern.includes("{episode}")) pattern = DEFAULT_TV_EPISODE
  const end = ep.episodeEnd !== undefined && ep.episode !== undefined && ep.episodeEnd > ep.episode ? `-E${pad2(ep.episodeEnd)}` : ""
  return cleanupName(pattern
    .replaceAll("{show}", sanitizeTitle(show.title))
    .replaceAll("{year}", (show.year || "").trim())
    .replaceAll("{season}", pad2(ep.season ?? 0))
    .replaceAll("{episode}", pad2(ep.episode ?? 0) + end)
    .replaceAll("{title}", sanitizeTitle(ep.episodeTitle || ""))
    .replaceAll("{format}", formatTag(ep.confirmedFormat, ext))
    .replaceAll("{tmdb}", ""))
}
