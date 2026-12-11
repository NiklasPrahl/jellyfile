import { VERSION } from "../ui/theme"
import { writeFileSync, existsSync, copyFileSync, readdirSync } from "node:fs"
import { join, dirname, extname, basename } from "node:path"
import { spawnSync } from "node:child_process"
import type { AppConfig } from "../types"
import { toIso1, parseLangList } from "./lang"
import { logError } from "./log"

const BASE = "https://api.opensubtitles.com/api/v1"

/**
 * Searches the directory containing videoPath for existing .srt files that belong
 * to this movie, copies them into movieDir named `${baseName}.${lang}.srt`, and
 * returns the array of language codes found.
 */
export function findLocalSubtitles(
  videoPath: string,
  movieDir: string,
  baseName: string,
  languages: string[] = ["en", "de"]
): string[] {
  const dir = dirname(videoPath)
  const videoExt = extname(videoPath)
  const videoBase = basename(videoPath, videoExt)
  const found: string[] = []

  try {
    const entries = readdirSync(dir)
    for (const f of entries) {
      if (f.startsWith(".") || !f.toLowerCase().endsWith(".srt")) continue
      const lower = f.toLowerCase()
      if (lower.startsWith(videoBase.toLowerCase())) {
        const rest = f.slice(videoBase.length).replace(/\.srt$/i, "").toLowerCase()
        const lang = detectSrtLanguage(rest, languages)
        if (lang && languages.includes(lang)) {
          const dest = join(movieDir, `${baseName}.${lang}.srt`)
          if (!existsSync(dest)) {
            copyFileSync(join(dir, f), dest)
          }
          if (!found.includes(lang)) found.push(lang)
        }
      }
    }
  } catch {}

  return found
}

/**
 * Language of a local .srt from the part after the video name (".en", "_eng", ".german", ...).
 * Without any hint the first configured language is assumed (legacy behaviour: German).
 */
export function detectSrtLanguage(rest: string, languages: string[]): string {
  const tokens = rest.split(/[._\-\s]+/).filter(Boolean)
  for (const t of tokens) {
    const l = toIso1(t)
    if (l && l.length === 2 && languages.includes(l)) return l
  }
  return languages[0] || "de"
}

export async function extractSubtitles(
  mkvPath: string,
  outputDir: string,
  baseName: string,
  mkvmergePath: string,
  mkvextractPath: string,
  languages: string[] = ["en", "de"]
): Promise<{ lang: string; ok: boolean; source: "mkv" | "opensubs" }[]> {
  const results: { lang: string; ok: boolean; source: "mkv" | "opensubs" }[] = []

  // 1. Identify tracks
  let idProc;
  try {
    idProc = spawnSync(mkvmergePath, ["--identify", "--identification-format", "json", mkvPath])
  } catch (err) {
    throw new Error(`mkvmerge not found or failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (idProc.status !== 0) {
    if (idProc.error) throw new Error(`mkvmerge error: ${idProc.error.message}`)
    return [] // Possibly just an invalid MKV or no tracks
  }

  const info = JSON.parse(idProc.stdout.toString())
  const tracks = info.tracks || []

  const toExtract: { id: number; lang: string; outPath: string }[] = []

  for (const lang of languages) {
    const track = tracks.find((t: any) => 
      t.type === "subtitles" && 
      toIso1(t.properties?.language) === lang &&
      (t.codec === "SubRip/SRT" || t.codec === "S_TEXT/UTF8")
    )

    if (track) {
      const outPath = `${outputDir}/${baseName}.${lang}.srt`
      toExtract.push({ id: track.id, lang, outPath })
    }
  }

  if (toExtract.length > 0) {
    const args = ["tracks", mkvPath]
    for (const item of toExtract) {
      args.push(`${item.id}:${item.outPath}`)
    }
    let extProc;
    try {
      extProc = spawnSync(mkvextractPath, args)
    } catch (err) {
      throw new Error(`mkvextract not found or failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    if (extProc.status === 0) {
      for (const item of toExtract) {
        if (existsSync(item.outPath)) {
          results.push({ lang: item.lang, ok: true, source: "mkv" })
        }
      }
    } else {
       if (extProc.error) throw new Error(`mkvextract error: ${extProc.error.message}`)
    }
  }

  return results
}

/**
 * Jellyfin only attaches an external subtitle if its name equals the video file name
 * (plus language code). When a movie has two video files (MKV and MP4, which have
 * different tags), the subtitles are copied for the second file name.
 */
export function duplicateSubtitles(
  dir: string,
  fromBase: string,
  toBase: string,
  languages: string[] = ["en", "de"]
): string[] {
  const copied: string[] = []
  if (fromBase === toBase) return copied
  for (const lang of languages) {
    const src = join(dir, `${fromBase}.${lang}.srt`)
    const dst = join(dir, `${toBase}.${lang}.srt`)
    if (existsSync(src) && !existsSync(dst)) {
      copyFileSync(src, dst)
      copied.push(lang)
    }
  }
  return copied
}

export async function downloadSubtitles(
  title: string,
  year: string,
  outputDir: string,
  baseName: string,
  apiKey: string,
  username: string,
  password: string,
  languages: string[] = ["en", "de"],
  alreadyFound: string[] = [],
  episode?: { season: number; episode: number; parentTmdbId?: number }
): Promise<{ lang: string; ok: boolean; source: "mkv" | "opensubs"; error?: string }[]> {
  const headers: Record<string, string> = {
    "Api-Key": apiKey,
    "Content-Type": "application/json",
    "User-Agent": `Jellyfile v${VERSION}`,
  }

  let token = ""
  if (username && password) {
    try {
      const r = await fetch(`${BASE}/login`, {
        method: "POST", headers,
        body: JSON.stringify({ username, password }),
      })
      if (r.ok) token = ((await r.json()) as any).token || ""
    } catch {}
  }

  const results: { lang: string; ok: boolean; source: "mkv" | "opensubs"; error?: string }[] = []

  for (const lang of languages) {
    if (alreadyFound.includes(lang)) continue

    const outPath = `${outputDir}/${baseName}.${lang}.srt`
    try {
      const params = new URLSearchParams({ languages: lang, order_by: "download_count", order_direction: "desc" })
      if (episode) {
        // TV: search by show + season + episode (TMDB id of the show if known, else the show title)
        if (episode.parentTmdbId) params.set("parent_tmdb_id", String(episode.parentTmdbId))
        else params.set("query", title)
        params.set("season_number", String(episode.season))
        params.set("episode_number", String(episode.episode))
      } else {
        params.set("query", title)
        if (year) params.set("year", year)
      }
      const sr = await fetch(`${BASE}/subtitles?${params}`, { headers })
      if (!sr.ok) throw new Error(`Search ${sr.status}`)

      const subs = ((await sr.json()) as any).data || []
      if (!subs.length) { results.push({ lang, ok: false, source: "opensubs", error: "Not found" }); continue }

      const fileId = subs[0].attributes?.files?.[0]?.file_id
      if (!fileId) { results.push({ lang, ok: false, source: "opensubs", error: "No file" }); continue }

      const dlH = { ...headers }
      if (token) dlH["Authorization"] = `Bearer ${token}`

      const dr = await fetch(`${BASE}/download`, {
        method: "POST", headers: dlH,
        body: JSON.stringify({ file_id: fileId }),
      })
      if (!dr.ok) throw new Error(`Download req ${dr.status}`)

      const link = ((await dr.json()) as any).link
      if (!link) throw new Error("No download link")

      const fr = await fetch(link)
      if (!fr.ok) throw new Error(`File download ${fr.status}`)

      writeFileSync(outPath, await fr.text(), "utf-8")
      results.push({ lang, ok: true, source: "opensubs" })
    } catch (err) {
      results.push({ lang, ok: false, source: "opensubs", error: err instanceof Error ? err.message : String(err) })
    }
    await new Promise((r) => setTimeout(r, 1000))
  }

  return results
}

export interface CollectSubtitlesInput {
  sourcePath: string
  dir: string
  /** subtitle base name (video name without extension) */
  base: string
  config: AppConfig
  title: string
  year: string
  episode?: { season: number; episode: number; parentTmdbId?: number }
  logContext: string
}

/**
 * Subtitle step shared by movies and TV:
 * 1. local .srt next to the source, 2. text subtitles inside the MKV, 3. OpenSubtitles for the rest.
 * Errors are logged and never fail the item. Returns the languages that exist afterwards.
 */
export async function collectSubtitles(input: CollectSubtitlesInput): Promise<string[]> {
  const { sourcePath, dir, base, config, logContext } = input
  const languages = parseLangList(config.subtitleLanguages)
  let found: string[] = []

  try {
    found = findLocalSubtitles(sourcePath, dir, base, languages)
  } catch (e) {
    logError(e, `Local Subtitles: ${logContext}`)
  }

  if (sourcePath.toLowerCase().endsWith(".mkv")) {
    try {
      const ext = await extractSubtitles(sourcePath, dir, base, config.mkvmergePath, config.mkvextractPath, languages)
      for (const r of ext) if (r.ok && !found.includes(r.lang)) found.push(r.lang)
    } catch (e) {
      logError(e, `Subtitle Extraction: ${logContext}`)
    }
  }

  if (config.opensubsApiKey && found.length < languages.length) {
    try {
      const dl = await downloadSubtitles(
        input.title, input.year, dir, base,
        config.opensubsApiKey, config.opensubsUsername, config.opensubsPassword,
        languages, found, input.episode
      )
      for (const r of dl) if (r.ok && !found.includes(r.lang)) found.push(r.lang)
    } catch (e) {
      logError(e, `OpenSubtitles: ${logContext}`)
    }
  }
  return found
}
