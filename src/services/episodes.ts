import { readdirSync, statSync } from "node:fs"
import { join, extname, relative, basename } from "node:path"
import type { AppConfig, EpisodeFile, MediaFormat, ShowInfo } from "../types"
import { probeMedia, describeForPrompt } from "./mediainfo"
import { humanSize } from "./format"
import { callLlmJson, SEARCH_CAPABLE, type LlmCallOptions } from "./llm"
import { sanitizeTitle, episodeCode } from "./naming"
import { logError } from "./log"

/**
 * TV pipeline, part 1: find episode files, read their technical data and let an AI
 * with web search map them to season/episode (the workflow of pasting MediaInfo output
 * into an online assistant, built in).
 */

const VIDEO_EXT = new Set([".mkv", ".mp4", ".m4v"])
const MAX_DEPTH = 3

/** Finds video files recursively (one subfolder per disc is typical). Natural sort. */
export function findEpisodeFiles(dir: string): { path: string; group: string; size: number }[] {
  const out: { path: string; group: string; size: number }[] = []
  const walk = (d: string, depth: number) => {
    let entries: string[]
    try { entries = readdirSync(d) } catch { return }
    for (const e of entries) {
      if (e.startsWith(".")) continue
      const full = join(d, e)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { if (depth < MAX_DEPTH) walk(full, depth + 1); continue }
      if (!VIDEO_EXT.has(extname(e).toLowerCase())) continue
      out.push({ path: full, group: relative(dir, d), size: st.size })
    }
  }
  walk(dir, 0)
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
  return out.sort((a, b) => collator.compare(a.group, b.group) || collator.compare(basename(a.path), basename(b.path)))
}

function formatFromResolution(w: number, h: number, sizeBytes: number): MediaFormat {
  if (h >= 2000 || w >= 3800) return "Blu-ray-4K"
  if (h >= 700 || w >= 1270) return "Blu-ray"
  if (h > 0) return "DVD"
  return sizeBytes > 50 * 1024 ** 3 ? "Blu-ray-4K" : sizeBytes > 12 * 1024 ** 3 ? "Blu-ray" : "DVD"
}

/** Reads "S01E03" style codes that are already in a file name. */
export function codeFromName(name: string): { season: number; episode: number; episodeEnd?: number } | null {
  const m = name.match(/s(\d{1,2})[ ._-]?e(\d{1,3})(?:[ ._-]?-?e(\d{1,3}))?/i)
  if (!m) return null
  const season = parseInt(m[1], 10), episode = parseInt(m[2], 10)
  const end = m[3] ? parseInt(m[3], 10) : undefined
  return { season, episode, episodeEnd: end && end > episode ? end : undefined }
}

export async function scanEpisodes(
  dir: string,
  config: AppConfig,
  onProgress?: (i: number, total: number) => void,
): Promise<EpisodeFile[]> {
  const files = findEpisodeFiles(dir)
  const out: EpisodeFile[] = []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const media = await probeMedia(f.path, config)
    const fmt = formatFromResolution(media.width || 0, media.height || 0, f.size)
    const isMp4 = !f.path.toLowerCase().endsWith(".mkv")
    const code = codeFromName(basename(f.path))
    out.push({
      id: crypto.randomUUID(),
      originalPath: f.path,
      originalName: basename(f.path),
      group: f.group,
      sizeBytes: f.size,
      sizeHuman: humanSize(f.size),
      media,
      detectedFormat: fmt,
      confirmedFormat: fmt,
      conversionMode: isMp4 ? "mp4_only" : config.tvConversionMode,
      season: code?.season,
      episode: code?.episode,
      episodeEnd: code?.episodeEnd,
      episodeTitle: "",
      skip: false,
      status: "pending",
    })
    onProgress?.(i + 1, files.length)
  }
  return out
}

// ── AI prompt ────────────────────────────────────────────────────────────────

export interface ShowHint {
  title: string
  season: string
  year: string
}

const LANG_NAMES: Record<string, string> = { de: "Deutsch", en: "Englisch", fr: "Französisch", es: "Spanisch", it: "Italienisch", nl: "Niederländisch" }

export function buildEpisodePrompt(hint: ShowHint, eps: EpisodeFile[], language: string, webSearch: boolean): string {
  const lang = LANG_NAMES[language] || language
  const lines = eps.map((e, i) =>
    `#${i + 1} | Ordner: ${e.group || "-"} | Datei: ${e.originalName} | ${describeForPrompt(e.media, e.sizeBytes)}`)
  const research = webSearch
    ? "1. Recherchiere im Web den vollständigen Episodenführer der Serie (z. B. Wikipedia, fernsehserien.de, TheTVDB, IMDb) mit Laufzeiten, Reihenfolge und – falls verfügbar – der Aufteilung auf die Discs der DVD-/Blu-ray-Veröffentlichung."
    : "1. Nutze dein Wissen über den Episodenführer der Serie (Laufzeiten, Reihenfolge, Disc-Aufteilung). Websuche ist nicht verfügbar; sei bei Unsicherheit ehrlich (confidence \"low\")."
  return `Du bist ein Experte für TV-Serien und Episodenführer. Ich habe Videodateien von DVDs/Blu-rays einer Serie gerippt. Die Dateinamen sind oft nichtssagend (z. B. "title_t03.mkv"). Ordne jede Datei der richtigen Folge zu.

Hinweise des Nutzers:
- Serie: ${hint.title.trim() || "unbekannt – ermittle sie aus Ordnernamen, Dateinamen und Container-Titeln"}
- Staffel: ${hint.season.trim() || "unbekannt"}
- Jahr der Erstausstrahlung: ${hint.year.trim() || "unbekannt"}

Vorgehen:
${research}
2. Ordne die Dateien vor allem über die exakte Laufzeit zu, außerdem über die Reihenfolge auf der Disc (Ordner + Titelnummer), die Kapitelanzahl, Container-Titel und Tonspuren. Die Titelnummern einer Disc entsprechen oft, aber nicht immer, der Episodenreihenfolge.
3. Erkenne Dateien, die keine reguläre Folge sind: "Play All"-Titel (Laufzeit ≈ Summe mehrerer Folgen), Duplikate (gleiche Laufzeit wie eine andere Datei), Bonusmaterial, Trailer, Recaps. Setze für sie "skip": true.
4. Enthält eine Datei mehrere Folgen (Doppelfolge), setze "episode" auf die erste und "episodeEnd" auf die letzte Folgennummer, sonst "episodeEnd": null.
5. Specials gehören zu Staffel 0.
6. Episodentitel auf ${lang} (offizieller Titel der ${lang}en Ausstrahlung, sonst Originaltitel). Seriennamen ebenso auf ${lang}.

Regeln für Titel:
- Sonderzeichen ' " , ? % & sind verboten. Ersetze & durch "and", alle anderen entfernen.
- Verboten sind außerdem < > / \\ | * Entferne sie. Einen Doppelpunkt ersetzt du durch " - ".
- Umlaute sind erlaubt.

Antworte ausschließlich mit JSON in genau diesem Format (keine Erklärungen außerhalb des JSON):
{
  "show": { "title": "Serientitel", "originalTitle": "Originaltitel", "year": "Jahr der Erstausstrahlung" },
  "episodes": [
    { "id": 1, "season": 1, "episode": 1, "episodeEnd": null, "title": "Episodentitel", "skip": false, "confidence": "high", "note": "kurze Begründung" }
  ]
}
"confidence" ist "high", "medium" oder "low". Jede Datei-ID (#1 bis #${eps.length}) muss genau einmal vorkommen.

Dateien:
${lines.join("\n")}`
}

const intOrUndef = (v: any): number | undefined => {
  const n = typeof v === "number" ? v : parseInt(String(v ?? ""), 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** Applies one AI answer to the episodes of the chunk. Returns how many files were assigned. */
export function applyEpisodeAnswer(answer: any, chunk: EpisodeFile[], show: ShowInfo): number {
  const s = answer?.show
  if (s && typeof s === "object") {
    if (s.title && !show.title) show.title = sanitizeTitle(String(s.title))
    if (s.originalTitle && !show.originalTitle) show.originalTitle = String(s.originalTitle)
    if (s.year && !show.year) show.year = String(s.year).trim().slice(0, 4)
  }
  const list: any[] = Array.isArray(answer?.episodes) ? answer.episodes : Array.isArray(answer) ? answer : []
  let assigned = 0
  for (const item of list) {
    const id = intOrUndef(String(item?.id ?? "").replace(/^#/, ""))
    let ep = id !== undefined ? chunk[id - 1] : undefined
    if (!ep && item?.file) ep = chunk.find((e) => e.originalName === item.file)
    if (!ep) continue
    ep.skip = item.skip === true
    ep.season = intOrUndef(item.season)
    ep.episode = intOrUndef(item.episode)
    const end = intOrUndef(item.episodeEnd)
    ep.episodeEnd = end !== undefined && ep.episode !== undefined && end > ep.episode ? end : undefined
    if (!ep.titleEdited) ep.episodeTitle = sanitizeTitle(String(item.title ?? ""))
    ep.confidence = ["high", "medium", "low"].includes(item.confidence) ? item.confidence : undefined
    ep.aiNote = item.note ? String(item.note).slice(0, 300) : undefined
    ep.status = ep.skip ? "skipped" : "title-resolved"
    ep.error = undefined
    assigned++
  }
  return assigned
}

export interface ResolveEpisodesOptions extends LlmCallOptions {
  onProgress?: (done: number, total: number) => void
}

/**
 * Asks the TV AI provider (with web search where available). Files are sent per disc
 * folder in chunks of up to 40; the show found in the first chunk is passed on.
 */
export async function resolveEpisodes(
  episodes: EpisodeFile[],
  hint: ShowHint,
  show: ShowInfo,
  config: AppConfig,
  opts: ResolveEpisodesOptions = {},
): Promise<void> {
  const provider = config.tvLlmProvider
  const webSearch = SEARCH_CAPABLE[provider]
  const chunks: EpisodeFile[][] = []
  let current: EpisodeFile[] = []
  for (const ep of episodes) {
    if (current.length >= 40) { chunks.push(current); current = [] }
    current.push(ep)
  }
  if (current.length) chunks.push(current)

  const h = { ...hint }
  let done = 0
  for (const chunk of chunks) {
    for (const ep of chunk) ep.status = "pending"
    const prompt = buildEpisodePrompt(h, chunk, config.metadataLanguage || "de", webSearch)
    try {
      const answer = await callLlmJson({ prompt, webSearch, provider }, config, opts)
      applyEpisodeAnswer(answer, chunk, show)
    } catch (e) {
      logError(e, "TV episode resolution")
      throw e
    }
    for (const ep of chunk) {
      if (ep.status === "pending") { ep.status = "error"; ep.error = "Not found in AI response" }
    }
    if (!h.title && show.title) h.title = show.title
    if (!h.year && show.year) h.year = show.year
    done += chunk.length
    opts.onProgress?.(done, episodes.length)
  }
}

/** Episodes that would be written to the same file name (same show/season/episode). */
export function findConflicts(episodes: EpisodeFile[]): Map<string, EpisodeFile[]> {
  const byCode = new Map<string, EpisodeFile[]>()
  for (const ep of episodes) {
    if (ep.skip || ep.season === undefined || ep.episode === undefined) continue
    const last = ep.episodeEnd ?? ep.episode
    for (let n = ep.episode; n <= last; n++) {
      const key = episodeCode(ep.season, n)
      const list = byCode.get(key) || []
      list.push(ep)
      byCode.set(key, list)
    }
  }
  for (const [k, v] of byCode) if (v.length < 2) byCode.delete(k)
  return byCode
}

/** Problems that block processing (null if everything is fine). */
export function validateForProcessing(episodes: EpisodeFile[], show: ShowInfo): string | null {
  if (!show.title.trim()) return "Show name missing – press N to enter it"
  const active = episodes.filter((e) => !e.skip)
  if (!active.length) return "All files are skipped"
  const missing = active.filter((e) => e.season === undefined || e.episode === undefined)
  if (missing.length) return `${missing.length} file(s) without season/episode – press E to set or X to skip`
  const conflicts = findConflicts(episodes)
  if (conflicts.size) return `${[...conflicts.keys()][0]} is assigned more than once`
  return null
}
