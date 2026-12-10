import { existsSync, writeFileSync } from "node:fs"
import type { EpisodeFile, ShowInfo } from "../types"
import { esc } from "./nfo"
import type { TmdbEpisode } from "./tvmeta"

/**
 * Jellyfin/Kodi NFO files for TV shows. Same rules as for movies:
 * <lockdata>false</lockdata> (Jellyfin may still add metadata), only the title is
 * locked when it is a custom title, no forced image paths. Existing NFO files are
 * never overwritten (the user may have edited them).
 */

const XML_HEAD = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>'

export function buildTvShowNfo(d: any, show: ShowInfo): string {
  const lines = [XML_HEAD, "<tvshow>"]
  const t = (tag: string, v: string | number | undefined | null, indent = 2) => {
    if (v === undefined || v === null || v === "") return
    lines.push(" ".repeat(indent) + `<${tag}>${esc(String(v))}</${tag}>`)
  }
  const title = show.title || d?.name || ""
  t("title", title)
  if (d?.original_name && d.original_name !== title) t("originaltitle", d.original_name)
  t("lockdata", "false")
  if (d?.name && title && d.name !== title) t("lockedfields", "Name")
  t("plot", d?.overview)
  const first = d?.first_air_date || ""
  t("year", first.slice(0, 4) || show.year)
  t("premiered", first)
  t("status", d?.status)
  if (d?.vote_average) t("rating", Math.round(d.vote_average * 1000) / 1000)
  const de = (d?.content_ratings?.results || []).find((r: any) => r.iso_3166_1 === "DE")
  if (de?.rating) t("mpaa", `FSK-${de.rating}`)
  for (const g of d?.genres ?? []) t("genre", g.name)
  for (const n of d?.networks ?? []) t("studio", n.name)
  if (d?.id || show.tmdbId) {
    t("tmdbid", d?.id ?? show.tmdbId)
    lines.push(`  <uniqueid type="tmdb" default="true">${esc(String(d?.id ?? show.tmdbId))}</uniqueid>`)
  }
  const tvdb = d?.external_ids?.tvdb_id ?? show.tvdbId
  if (tvdb) {
    t("tvdbid", tvdb)
    lines.push(`  <uniqueid type="tvdb">${esc(String(tvdb))}</uniqueid>`)
  }
  const imdb = d?.external_ids?.imdb_id
  if (imdb) {
    t("imdb_id", imdb)
    lines.push(`  <uniqueid type="imdb">${esc(String(imdb))}</uniqueid>`)
  }
  const cast: any[] = (d?.credits?.cast ?? []).slice(0, 15)
  cast.forEach((a, i) => {
    lines.push("  <actor>", `    <name>${esc(a.name)}</name>`, `    <role>${esc(a.character ?? "")}</role>`,
      "    <type>Actor</type>", `    <sortorder>${i}</sortorder>`, "  </actor>")
  })
  lines.push("</tvshow>")
  return lines.join("\n") + "\n"
}

/**
 * Episode NFO. Multi-episode files get one <episodedetails> block per episode
 * (supported by Jellyfin and Kodi).
 */
export function buildEpisodeNfo(ep: EpisodeFile, show: ShowInfo, tmdbEps: (TmdbEpisode | undefined)[]): string {
  const blocks: string[] = [XML_HEAD]
  const first = ep.episode ?? 0
  const last = ep.episodeEnd ?? first
  for (let n = first; n <= last; n++) {
    const d = tmdbEps[n - first]
    const lines = ["<episodedetails>"]
    const t = (tag: string, v: string | number | undefined | null) => {
      if (v === undefined || v === null || v === "") return
      lines.push(`  <${tag}>${esc(String(v))}</${tag}>`)
    }
    // single file: our (possibly edited) title; multi-episode: each part's own title
    const title = last === first ? ep.episodeTitle || d?.name : d?.name || ep.episodeTitle
    t("title", title)
    t("showtitle", show.title)
    t("season", ep.season ?? 0)
    t("episode", n)
    t("lockdata", "false")
    if (title && d?.name && title !== d.name) t("lockedfields", "Name")
    t("plot", d?.overview)
    t("aired", d?.air_date)
    if (d?.vote_average) t("rating", Math.round(d.vote_average * 1000) / 1000)
    for (const c of d?.crew ?? []) if (c.job === "Director") t("director", c.name)
    const writers = Array.from(new Set((d?.crew ?? []).filter((c) => c.department === "Writing").map((c) => c.name)))
    for (const w of writers) t("credits", w)
    if (ep.media.durationSec && last === first) t("runtime", Math.round(ep.media.durationSec / 60))
    if (d?.id) lines.push(`  <uniqueid type="tmdb" default="true">${esc(String(d.id))}</uniqueid>`)
    ;(d?.guest_stars ?? []).slice(0, 10).forEach((g, i) => {
      lines.push("  <actor>", `    <name>${esc(g.name)}</name>`, `    <role>${esc(g.character ?? "")}</role>`,
        "    <type>GuestStar</type>", `    <sortorder>${i}</sortorder>`, "  </actor>")
    })
    lines.push("</episodedetails>")
    blocks.push(lines.join("\n"))
  }
  return blocks.join("\n") + "\n"
}

/** Writes the file unless it exists. Returns true if written. */
export function writeIfMissing(path: string, content: string): boolean {
  if (existsSync(path)) return false
  writeFileSync(path, content, { encoding: "utf-8", flag: "wx" })
  return true
}
