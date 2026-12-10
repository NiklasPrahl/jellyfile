import { mkdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import type { MovieFile, AppConfig, MediaFormat } from "../types"
import { convertToMp4 } from "./handbrake"
import { collectSubtitles, duplicateSubtitles } from "./subtitles"
import { organizeMovie } from "./organizer"
import { folderName, fileBase } from "./naming"
import { downloadArtwork, matchMovie } from "./artwork"
import { writeNfo } from "./nfo"
import { logError } from "./log"
import { parseLangList } from "./lang"

export { logError }

export function presetFor(format: MediaFormat, config: AppConfig): string {
  return format === "Blu-ray-4K" ? config.handbrakePreset4K
    : format === "Blu-ray" ? config.handbrakePresetBluRay
    : config.handbrakePresetDVD
}

export async function runPipeline(
  movies: MovieFile[],
  config: AppConfig,
  onUpdate: (movies: MovieFile[], idx: number, pct: number) => void
): Promise<void> {
  const tmpDir = join(config.outputDir, ".tmp")
  try {
    mkdirSync(tmpDir, { recursive: true })
  } catch (e) {
    logError(e, "Setup TMP Directory")
  }

  for (let i = 0; i < movies.length; i++) {
    const m = movies[i]
    if (m.status === "error" || m.status === "done") continue

    try {
      // 0. TMDB match (only if not done yet, e.g. title/year was edited in the review step).
      // The TMDB ID may become part of the folder/file names, so this must happen before naming.
      if (config.tmdbApiKey && !m.tmdbChecked) {
        try {
          await matchMovie(m, config)
        } catch (e) {
          m.tmdbChecked = true
          logError(e, `TMDB match: ${m.originalName}`)
        }
      }

      const isMkvSource = m.originalPath.toLowerCase().endsWith(".mkv")
      const isMp4Source = m.originalPath.toLowerCase().endsWith(".mp4")
      const movieDir = join(config.outputDir, folderName(m, config))
      const mkvBase = fileBase(m, "mkv", config)
      const mp4Base = fileBase(m, "mp4", config)

      // 1. Convert MKV -> MP4 (if needed; MP4 sources are already converted and skipped)
      let mp4Path: string | undefined
      if (isMkvSource && m.conversionMode !== "mkv_only") {
        m.status = "converting"
        onUpdate(movies, i, 0)

        const preset = presetFor(m.confirmedFormat, config)

        const mp4Tmp = join(tmpDir, `${m.id}.mp4`)
        const res = await convertToMp4(m.originalPath, mp4Tmp, preset, config.handbrakePath, (pct) => {
          onUpdate(movies, i, pct)
        })

        if (!res.success) {
          m.status = "error"
          m.error = res.error
          logError(res.error, `HandBrake: ${m.originalName}`)
          onUpdate(movies, i, 0)
          continue
        }
        mp4Path = mp4Tmp
      }

      // Which video files will exist in the movie folder?
      const hasMkvOut = isMkvSource && m.conversionMode !== "mp4_only"
      const hasMp4Out = !!mp4Path || isMp4Source
      // Subtitles are written for the first video file; a copy is made for the second one.
      const subBase = hasMkvOut ? mkvBase : mp4Base

      // 2. Subtitles (local .srt, MKV text tracks, OpenSubtitles)
      m.status = "subtitles"
      onUpdate(movies, i, 0)
      try {
        mkdirSync(movieDir, { recursive: true })
        await collectSubtitles({
          sourcePath: m.originalPath, dir: movieDir, base: subBase, config,
          title: m.resolvedTitle, year: m.resolvedYear, logContext: m.originalName,
        })
      } catch (e) {
        logError(e, `Subtitles: ${m.originalName}`)
      }

      // MKV and MP4 have different tags, so the subtitles must exist under both names
      if (hasMkvOut && hasMp4Out) {
        try {
          duplicateSubtitles(movieDir, mkvBase, mp4Base, parseLangList(config.subtitleLanguages))
        } catch (e) {
          logError(e, `Subtitle copy: ${m.originalName}`)
        }
      }

      // 3. Organize files into the Jellyfin structure
      m.status = "organizing"
      onUpdate(movies, i, 0)

      // Ensure folder exists before moving/copying
      mkdirSync(movieDir, { recursive: true })
      organizeMovie(m, config.outputDir, config, mp4Path)

      // Cleanup original MKV if mp4_only
      if (m.conversionMode === "mp4_only" && isMkvSource) {
        try {
          unlinkSync(m.originalPath)
        } catch (e) {
          logError(e, `Cleanup MKV: ${m.originalName}`)
        }
      }

      // 4. Artwork (optional, needs a TMDB API key). Errors never fail the movie.
      if (config.tmdbApiKey) {
        m.status = "artwork"
        onUpdate(movies, i, 0)
        try {
          const art = await downloadArtwork(m, movieDir, config)
          if (!art.ok && !art.skipped) logError(art.reason || "unknown", `Artwork: ${m.originalName}`)
        } catch (e) {
          logError(e, `Artwork: ${m.originalName}`)
        }
      }

      // 5. NFO (optional, needs a TMDB API key). Errors never fail the movie.
      if (config.tmdbApiKey) {
        try {
          const nfo = await writeNfo(m, movieDir, config)
          if (!nfo.ok && !nfo.skipped) logError(nfo.reason || "unknown", `NFO: ${m.originalName}`)
        } catch (e) {
          logError(e, `NFO: ${m.originalName}`)
        }
      }

      m.status = "done"
      onUpdate(movies, i, 100)
    } catch (e) {
      m.status = "error"
      m.error = e instanceof Error ? e.message : String(e)
      logError(e, `Processing Loop: ${m.originalName}`)
      onUpdate(movies, i, 0)
    }
  }
}
