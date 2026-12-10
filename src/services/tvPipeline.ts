import { mkdirSync, copyFileSync, renameSync, existsSync, unlinkSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { AppConfig, EpisodeFile, ShowInfo } from "../types"
import { convertToMp4 } from "./handbrake"
import { collectSubtitles, duplicateSubtitles } from "./subtitles"
import { showFolderName, seasonFolderName, episodeFileBase, episodeCode } from "./naming"
import { downloadArtworkFor, downloadSingleImage, pickPoster, parseLanguages } from "./artwork"
import { matchShow, verifyEpisodes, SeasonCache, fetchShowDetails, fetchSeasonImages, type TmdbEpisode } from "./tvmeta"
import { buildTvShowNfo, buildEpisodeNfo, writeIfMissing } from "./tvnfo"
import { presetFor } from "./pipeline"
import { parseLangList } from "./lang"
import { logError, errMsg } from "./log"

/**
 * TV pipeline, part 2: per episode convert (optional) → subtitles → copy into
 * Show/Season XX/ → episode NFO + thumbnail; afterwards show artwork, tvshow.nfo and
 * season posters. Nothing is ever overwritten; errors of optional steps never fail an episode.
 */

export type TvUpdate = (episodes: EpisodeFile[], idx: number, pct: number) => void

export async function runTvPipeline(episodes: EpisodeFile[], show: ShowInfo, config: AppConfig, onUpdate: TvUpdate): Promise<void> {
  const cache = new SeasonCache(config)
  if (config.tmdbApiKey && !show.tmdbChecked) {
    try {
      await matchShow(show, config)
      await verifyEpisodes(episodes, show, config, cache)
    } catch (e) { logError(e, "TMDB show match") }
  }

  const showDir = join(config.tvOutputDir, showFolderName(show, config))
  const tmpDir = join(config.tvOutputDir, ".tmp")
  try { mkdirSync(tmpDir, { recursive: true }) } catch (e) { logError(e, "Setup TMP Directory") }
  const seasonsDone = new Set<number>()
  const subLangs = parseLangList(config.subtitleLanguages)

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i]
    if (ep.status === "done") continue
    if (ep.skip) { ep.status = "skipped"; onUpdate(episodes, i, 0); continue }
    if (ep.season === undefined || ep.episode === undefined) {
      ep.status = "error"; ep.error = "No season/episode"; onUpdate(episodes, i, 0); continue
    }
    const ctx = `${episodeCode(ep.season, ep.episode, ep.episodeEnd)} ${ep.originalName}`
    try {
      const isMkv = ep.originalPath.toLowerCase().endsWith(".mkv")
      const srcExt = isMkv ? "mkv" : "mp4"
      const seasonDir = join(showDir, seasonFolderName(ep.season, config))
      mkdirSync(seasonDir, { recursive: true })
      const mkvBase = episodeFileBase(show, ep, "mkv", config)
      const mp4Base = episodeFileBase(show, ep, "mp4", config)

      // 1. HandBrake (MKV sources only, if wanted)
      let mp4Tmp: string | undefined
      if (isMkv && ep.conversionMode !== "mkv_only") {
        ep.status = "converting"
        onUpdate(episodes, i, 0)
        const out = join(tmpDir, `${ep.id}.mp4`)
        const res = await convertToMp4(ep.originalPath, out, presetFor(ep.confirmedFormat, config), config.handbrakePath, (pct) => onUpdate(episodes, i, pct))
        if (!res.success) {
          ep.status = "error"; ep.error = res.error; logError(res.error, `HandBrake: ${ctx}`); onUpdate(episodes, i, 0); continue
        }
        mp4Tmp = out
      }
      const hasMkvOut = isMkv && ep.conversionMode !== "mp4_only"
      const hasMp4Out = !!mp4Tmp || !isMkv
      const primaryBase = hasMkvOut ? mkvBase : mp4Base

      // 2. Subtitles
      ep.status = "subtitles"
      onUpdate(episodes, i, 0)
      await collectSubtitles({
        sourcePath: ep.originalPath, dir: seasonDir, base: primaryBase, config,
        title: show.title, year: show.year, logContext: ctx,
        episode: { season: ep.season, episode: ep.episode, parentTmdbId: show.tmdbId },
      })
      if (hasMkvOut && hasMp4Out) {
        try { duplicateSubtitles(seasonDir, mkvBase, mp4Base, subLangs) } catch (e) { logError(e, `Subtitle copy: ${ctx}`) }
      }

      // 3. Organize (copy, never overwrite)
      ep.status = "organizing"
      onUpdate(episodes, i, 0)
      if (hasMkvOut) {
        const dest = join(seasonDir, `${mkvBase}.mkv`)
        if (!existsSync(dest)) copyFileSync(ep.originalPath, dest)
      } else if (!isMkv) {
        const dest = join(seasonDir, `${mp4Base}.${srcExt === "mkv" ? "mkv" : "mp4"}`)
        if (!existsSync(dest)) copyFileSync(ep.originalPath, dest)
      }
      if (mp4Tmp && existsSync(mp4Tmp)) {
        const dest = join(seasonDir, `${mp4Base}.mp4`)
        if (!existsSync(dest)) renameSync(mp4Tmp, dest)
      }
      if (ep.conversionMode === "mp4_only" && isMkv) {
        try { unlinkSync(ep.originalPath) } catch (e) { logError(e, `Cleanup MKV: ${ctx}`) }
      }

      // 4. Episode NFO + thumbnail (needs TMDB)
      if (config.tmdbApiKey && show.tmdbId) {
        ep.status = "artwork"
        onUpdate(episodes, i, 0)
        try {
          const season = await cache.get(show.tmdbId, ep.season)
          const last = ep.episodeEnd ?? ep.episode
          const tmdbEps: (TmdbEpisode | undefined)[] = []
          for (let n = ep.episode; n <= last; n++) tmdbEps.push(season.find((e) => e.episode_number === n))
          const xml = buildEpisodeNfo(ep, show, tmdbEps)
          if (hasMkvOut) writeIfMissing(join(seasonDir, `${mkvBase}.nfo`), xml)
          if (hasMp4Out) writeIfMissing(join(seasonDir, `${mp4Base}.nfo`), xml)
          const still = tmdbEps[0]?.still_path
          if (still) {
            for (const base of [hasMkvOut ? mkvBase : null, hasMp4Out ? mp4Base : null].filter(Boolean) as string[]) {
              const has = readdirSync(seasonDir).some((f) => f.startsWith(`${base}-thumb.`))
              if (!has) await downloadSingleImage(still, `${base}-thumb`, seasonDir)
            }
          }
        } catch (e) { logError(e, `Episode NFO/thumb: ${ctx}`) }
      }

      seasonsDone.add(ep.season)
      ep.status = "done"
      onUpdate(episodes, i, 100)
    } catch (e) {
      ep.status = "error"
      ep.error = errMsg(e)
      logError(e, `TV Processing: ${ctx}`)
      onUpdate(episodes, i, 0)
    }
  }

  // 5. Show level: artwork, tvshow.nfo, season posters (optional, needs TMDB)
  if (!config.tmdbApiKey || !show.tmdbId || !seasonsDone.size) return
  try {
    mkdirSync(showDir, { recursive: true })
    const art = await downloadArtworkFor({ kind: "tv", tmdbId: show.tmdbId, fanartId: show.tvdbId, searchPoster: show.tmdbPoster }, showDir, config)
    if (!art.ok && !art.skipped) logError(art.reason || "unknown", `Show artwork: ${show.title}`)
  } catch (e) { logError(e, `Show artwork: ${show.title}`) }
  try {
    const details = await fetchShowDetails(show.tmdbId, config)
    writeIfMissing(join(showDir, "tvshow.nfo"), buildTvShowNfo(details, show))
  } catch (e) { logError(e, `tvshow.nfo: ${show.title}`) }
  const langs = parseLanguages(config.posterLanguages)
  for (const season of seasonsDone) {
    try {
      const dir = join(showDir, seasonFolderName(season, config))
      if (readdirSync(dir).some((f) => /^(poster|folder)\.(jpe?g|png|webp)$/i.test(f))) continue
      const imgs = await fetchSeasonImages(show.tmdbId, season, config)
      const best = pickPoster(imgs?.posters || [], langs)
      if (best?.file_path) await downloadSingleImage(best.file_path, "poster", dir)
    } catch (e) { logError(e, `Season poster ${season}: ${show.title}`) }
  }
}
