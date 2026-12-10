import { existsSync } from "node:fs"
import type { EpisodeFile, ShowInfo } from "../types"
import type { Ctx, Mode } from "./mode"
import { C, FORMATS, fmtLabel, MODE_LABELS, CONVERSION_MODES } from "../ui/theme"
import {
  txt, cell, growCell, row, spacer, heading, centered, tableHeader, windowStart, progressBar,
  fieldRow, button, statusIcon, clip, fmtDuration, type Node,
} from "../ui/kit"
import { scanEpisodes, resolveEpisodes, findConflicts, validateForProcessing, type ShowHint } from "../services/episodes"
import { audioLangs, subtitleLangs, resolutionLabel } from "../services/mediainfo"
import { matchShow, verifyEpisodes } from "../services/tvmeta"
import { sanitizeTitle, episodeCode, parseEpisodeInput, showFolderName } from "../services/naming"
import { runTvPipeline } from "../services/tvPipeline"
import { killActiveHandBrake } from "../services/handbrake"
import { SEARCH_CAPABLE } from "../services/llm"

/**
 * TV mode: init (directories + show hint) → 1. scan (MediaInfo) → 2. AI identification,
 * review & edit → 3. process into Show/Season XX/.
 */

type View = "init" | "scan" | "review" | "progress"

export function createTvMode(): Mode {
  let episodes: EpisodeFile[] = []
  let show: ShowInfo = { title: "", year: "" }
  let showEdited = false
  const hint: ShowHint = { title: "", season: "", year: "" }
  let view: View = "init"
  let sel = 0
  let procIdx = -1
  let procPct = 0
  let finished = false
  let abort: AbortController | null = null

  type InitField = { id: string; label: string; get: (ctx: Ctx) => string; set: (ctx: Ctx, v: string) => void }
  const INIT_FIELDS: InitField[] = [
    { id: "tvSourceDir", label: "TV Input Directory", get: (c) => c.config.tvSourceDir, set: (c, v) => { c.config.tvSourceDir = v; c.saveConfig() } },
    { id: "tvOutputDir", label: "TV Output Directory", get: (c) => c.config.tvOutputDir, set: (c, v) => { c.config.tvOutputDir = v; c.saveConfig() } },
    { id: "hintTitle", label: "Show (hint)", get: () => hint.title, set: (_c, v) => { hint.title = v } },
    { id: "hintSeason", label: "Season (hint)", get: () => hint.season, set: (_c, v) => { hint.season = v.replace(/[^\d]/g, "") } },
    { id: "hintYear", label: "Year (hint)", get: () => hint.year, set: (_c, v) => { hint.year = v.replace(/[^\d]/g, "").slice(0, 4) } },
  ]

  function reset() {
    episodes = []
    show = { title: "", year: "" }
    showEdited = false
    view = "init"
    sel = 0
    procIdx = -1
    procPct = 0
    finished = false
  }

  function go(v: View, ctx: Ctx) {
    view = v
    sel = 0
    ctx.setStatus("")
  }

  function aiLabel(ctx: Ctx): { text: string; color: string } {
    const p = ctx.config.tvLlmProvider
    const keyMissing =
      (p === "gemini" && !ctx.config.geminiApiKey) || (p === "groq" && !ctx.config.groqApiKey) ||
      (p === "perplexity" && !ctx.config.perplexityApiKey)
    if (keyMissing) return { text: `AI: ${p} – API key missing (Settings)`, color: C.red }
    if (!SEARCH_CAPABLE[p]) return { text: `AI: ${p} – no web search, results are less reliable`, color: C.yellow }
    return { text: `AI: ${p} with web search${ctx.config.tmdbApiKey ? " · TMDB check on" : " · TMDB check off (no key)"}`, color: C.dim }
  }

  // ── Views ───────────────────────────────────────────────────────────────
  function renderInit(ctx: Ctx): Node[] {
    const ai = aiLabel(ctx)
    const out: Node[] = [
      centered("TV episodes", C.text, true, ctx.width),
      centered("Hints are optional – the AI finds the show from folder, file and disc names.", C.dim, false, ctx.width),
      centered(ai.text, ai.color, false, ctx.width),
      spacer(1),
    ]
    INIT_FIELDS.forEach((f, i) => {
      out.push(fieldRow(f.label, f.get(ctx), {
        selected: sel === i, editing: ctx.editValue(`tv:${f.id}`), labelWidth: 24, valueWidth: Math.max(10, ctx.width - 28),
      }))
    })
    out.push(spacer(1))
    out.push(button("START SCAN", sel === INIT_FIELDS.length))
    return out
  }

  function renderScan(ctx: Ctx): Node[] {
    const out: Node[] = [heading("Step 1: Scan & MediaInfo",
      episodes.length ? "Enter Ask AI · M Manual · R Rescan · Esc Back" : "Enter Scan · Esc Back", ctx.width)]
    if (!episodes.length) {
      out.push(spacer(2), centered(ctx.busy ? "Scanning…" : "Press ENTER to scan.", C.accent, false, ctx.width))
      return out
    }
    out.push(spacer(1), ...tableHeader([
      { w: 4, label: "#" }, { w: "grow", label: "FILE" }, { w: 9, label: "DURATION" }, { w: 7, label: "RES" },
      { w: 4, label: "CH" }, { w: 14, label: "AUDIO" }, { w: 12, label: "SUBS" },
    ], ctx.width))
    const visible = Math.max(3, ctx.rows - 6)
    const start = windowStart(sel, episodes.length, visible)
    const fileWidth = ctx.width - 4 - 9 - 7 - 4 - 14 - 12 - 4
    episodes.slice(start, start + visible).forEach((e, i) => {
      const idx = start + i
      const isSel = idx === sel
      const rc = isSel ? C.accent : C.text
      out.push(row([
        cell(4, (isSel ? "▸" : " ") + (idx + 1), rc),
        growCell((e.group ? e.group + "/" : "") + e.originalName, fileWidth, rc),
        cell(9, fmtDuration(e.media.durationSec), isSel ? C.accent : C.green),
        cell(7, resolutionLabel(e.media), rc),
        cell(4, String(e.media.chapters || "-"), rc),
        cell(14, audioLangs(e.media).join(",") || "-", rc),
        cell(12, subtitleLangs(e.media).join(",") || "-", rc),
      ], { selected: isSel }))
    })
    const total = episodes.reduce((s, e) => s + e.media.durationSec, 0)
    out.push(txt(clip(`${episodes.length} files · ${fmtDuration(total)} total · source: ${episodes[0]?.media.source}`, ctx.width), C.dim))
    return out
  }

  function checkCell(e: EpisodeFile): { text: string; color: string } {
    if (e.skip) return { text: "skip", color: C.dim }
    if (e.tmdbCheck === "ok") return { text: `✓ ${e.tmdbRuntime ? e.tmdbRuntime + "m" : "ok"}`, color: C.green }
    if (e.tmdbCheck === "runtime") return { text: `⚠ runtime ${e.tmdbRuntime}m`, color: C.yellow }
    if (e.tmdbCheck === "missing") return { text: "✗ not on TMDB", color: C.red }
    return { text: "-", color: C.dim }
  }

  function renderReview(ctx: Ctx): Node[] {
    const conflicts = findConflicts(episodes)
    const conflictIds = new Set([...conflicts.values()].flat().map((e) => e.id))
    const tmdbInfo = !ctx.config.tmdbApiKey ? "TMDB: no key"
      : show.tmdbId ? `TMDB: ✓ ${show.tmdbName} (${show.tmdbYear})` : show.tmdbChecked ? "TMDB: ✗ no match" : "TMDB: not checked"
    const out: Node[] = [
      heading(`Step 2: Review · ${show.title || "(no show)"}${show.year ? ` (${show.year})` : ""}`, tmdbInfo, ctx.width),
      txt(clip("[E]pisode [T]itle [X]skip +/- [F]mt [M]ode · [N]ame [Y]ear [A]I [V]erify · Enter Next", ctx.width), C.dim),
      spacer(1),
    ]
    const codeW = 12, durW = 8, checkW = 15, fileW = Math.min(22, Math.max(12, Math.floor(ctx.width * 0.2)))
    const titleW = Math.max(10, ctx.width - 4 - fileW - durW - codeW - checkW - 4)
    out.push(...tableHeader([
      { w: 4, label: "#" }, { w: fileW, label: "FILE" }, { w: durW, label: "DUR" }, { w: codeW, label: "EPISODE" },
      { w: titleW, label: "TITLE" }, { w: checkW, label: "CHECK" },
    ], ctx.width))
    const visible = Math.max(3, ctx.rows - 9)
    const start = windowStart(sel, episodes.length, visible)
    episodes.slice(start, start + visible).forEach((e, i) => {
      const idx = start + i
      const isSel = idx === sel
      const rc = e.skip ? C.dim : isSel ? C.accent : C.text
      const editCode = isSel ? ctx.editValue("tv:code") : null
      const editTitle = isSel ? ctx.editValue("tv:title") : null
      const code = e.skip ? "– skip –" : episodeCode(e.season, e.episode, e.episodeEnd)
      const codeColor = editCode !== null ? C.green : conflictIds.has(e.id) || (!e.skip && e.episode === undefined) ? C.red
        : e.confidence === "low" ? C.yellow : rc
      const check = checkCell(e)
      out.push(row([
        cell(4, (isSel ? "▸" : " ") + (idx + 1), rc),
        cell(fileW, e.originalName, rc),
        cell(durW, fmtDuration(e.media.durationSec), rc),
        cell(codeW, editCode !== null ? editCode + "_" : code, codeColor),
        cell(titleW, editTitle !== null ? editTitle + "_" : e.episodeTitle || "(no title)", editTitle !== null ? C.green : rc),
        cell(checkW, check.text, check.color),
      ], { selected: isSel }))
    })
    const cur = episodes[sel]
    if (cur) {
      out.push(spacer(1))
      const conf = cur.confidence ? `AI ${cur.confidence}` : "AI –"
      out.push(txt(clip(`${conf}: ${cur.aiNote || "-"}`, ctx.width), cur.confidence === "low" ? C.yellow : C.dim))
      const tm = cur.tmdbEpisodeName ? `TMDB: ${cur.tmdbEpisodeName}${cur.tmdbAirDate ? " · " + cur.tmdbAirDate : ""}` : ""
      out.push(txt(clip(`${fmtLabel(cur.confirmedFormat)} (${MODE_LABELS[cur.conversionMode]}) · ${cur.group ? cur.group + "/" : ""}${cur.originalName}${tm ? " · " + tm : ""}`, ctx.width), C.dim))
    }
    return out
  }

  function renderProgress(ctx: Ctx): Node[] {
    const out: Node[] = [heading("Step 3: Processing", ctx.busy ? "" : finished ? "Enter Menu · Esc Back" : "Enter Start · Esc Back", ctx.width)]
    out.push(txt(clip(`→ ${ctx.config.tvOutputDir}/${showFolderName(show, ctx.config)}/`, ctx.width), C.dim), spacer(1))
    out.push(...tableHeader([
      { w: 4, label: "!" }, { w: 13, label: "STATUS" }, { w: 12, label: "EPISODE" }, { w: "grow", label: "TITLE" },
    ], ctx.width))
    const visible = Math.max(2, ctx.rows - 10)
    const start = windowStart(Math.max(0, procIdx), episodes.length, visible)
    for (const e of episodes.slice(start, start + visible)) {
      const { icon, color } = statusIcon(e.skip ? "skipped" : e.status)
      out.push(row([
        cell(4, icon, color), cell(13, (e.skip ? "skipped" : e.status).toUpperCase(), color),
        cell(12, e.skip ? "-" : episodeCode(e.season, e.episode, e.episodeEnd), color),
        growCell(e.status === "error" ? `${e.episodeTitle} – ${e.error || ""}` : e.episodeTitle, ctx.width - 32, color),
      ]))
    }
    out.push(spacer(1))
    if (ctx.busy && procIdx >= 0 && episodes[procIdx]) {
      const e = episodes[procIdx]
      out.push(centered(`Processing: ${episodeCode(e.season, e.episode, e.episodeEnd)} ${e.episodeTitle}`, C.yellow, true, ctx.width))
      out.push(centered(`${progressBar(procPct, 40)} ${Math.round(procPct)}%`, C.accent, false, ctx.width))
    } else if (finished) {
      const errors = episodes.filter((e) => e.status === "error").length
      out.push(centered(errors ? `Finished with ${errors} error(s) – see pipeline_error.log` : "All episodes processed!", errors ? C.yellow : C.green, true, ctx.width))
    } else if (!ctx.busy) {
      out.push(centered("Press ENTER to start processing.", C.accent, true, ctx.width))
    }
    return out
  }

  // ── Actions ─────────────────────────────────────────────────────────────
  async function scan(ctx: Ctx) {
    const dir = ctx.config.tvSourceDir
    if (!dir || !existsSync(dir)) { ctx.setError(`TV input directory not found: ${dir || "(not set)"}`); return }
    await ctx.runBusy("Scanning...", async () => {
      ctx.setStatus("Scanning & reading media info...")
      episodes = await scanEpisodes(dir, ctx.config, (i, n) => { ctx.setStatus(`Media info: ${i}/${n}`); ctx.render() })
      sel = 0
      if (!episodes.length) { ctx.setError("No MKV/MP4 files found!"); return }
      ctx.setStatus(`Found ${episodes.length} files. Press ENTER to identify them with AI.`)
    })
  }

  async function identify(ctx: Ctx) {
    abort = new AbortController()
    const signal = abort.signal
    const p = ctx.config.tvLlmProvider
    await ctx.runBusy("Asking AI...", async () => {
      if (!showEdited) show = { title: "", year: "" }
      ctx.setStatus(`Asking ${p}${SEARCH_CAPABLE[p] ? " (web search, can take a minute)" : ""}... [Esc = abort]`); ctx.render()
      try {
        await resolveEpisodes(episodes, hint, show, ctx.config, {
          autoRetry: ctx.config.llmAutoRetry === "on",
          signal,
          onRetry: (s, attempt) => { ctx.setStatus(`AI overloaded – retry #${attempt} in ${s}s [Esc = abort]`); ctx.render() },
          onProgress: (d, n) => { ctx.setStatus(`AI: ${d}/${n} files`); ctx.render() },
        })
      } finally {
        if (!show.title && hint.title) show.title = sanitizeTitle(hint.title)
        if (!show.year && hint.year) show.year = hint.year
      }
      await checkTmdb(ctx)
      go("review", ctx)
      const low = episodes.filter((e) => !e.skip && (e.confidence === "low" || e.tmdbCheck === "runtime" || e.tmdbCheck === "missing")).length
      ctx.setStatus(low ? `Identified – ${low} file(s) need a look (yellow/red)` : "Identified – please review")
    })
    abort = null
  }

  async function checkTmdb(ctx: Ctx) {
    if (!ctx.config.tmdbApiKey || !show.title) return
    ctx.setStatus("Checking TMDB..."); ctx.render()
    try {
      if (!show.tmdbChecked) await matchShow(show, ctx.config)
      await verifyEpisodes(episodes, show, ctx.config)
    } catch (e) {
      ctx.setError(e instanceof Error ? e.message : String(e))
    }
  }

  async function reverify(ctx: Ctx, rematchShow = false) {
    if (!ctx.config.tmdbApiKey) return
    await ctx.runBusy("Checking TMDB...", async () => {
      if (rematchShow) show.tmdbChecked = false
      await checkTmdb(ctx)
      ctx.setStatus("Updated!")
    })
  }

  async function process(ctx: Ctx) {
    const problem = validateForProcessing(episodes, show)
    if (problem) { ctx.setError(problem); return }
    await ctx.runBusy("Processing...", async () => {
      ctx.setStatus("")
      await runTvPipeline(episodes, show, ctx.config, (_eps, idx, pct) => { procIdx = idx; procPct = pct; ctx.render() })
      finished = true
      ctx.setStatus("All done!")
    })
  }

  // ── Mode ────────────────────────────────────────────────────────────────
  return {
    id: "tv",
    subtitle: "TV Show Pipeline",
    settingsGroup: "tv",
    steps: [
      { id: "scan", label: "SCAN", icon: "🔍" },
      { id: "review", label: "IDENTIFY", icon: "🧠" },
      { id: "progress", label: "PROCESS", icon: "🍿" },
    ],
    currentStep: () => view,
    doneSteps: () => {
      if (view === "review") return ["scan"]
      if (view === "progress") return finished ? ["scan", "review", "progress"] : ["scan", "review"]
      return []
    },
    enter(ctx, opts) {
      if (opts?.reset || finished) reset()
      if (typeof opts?.sourceDir === "string") { ctx.config.tvSourceDir = opts.sourceDir; ctx.saveConfig() }
    },
    abort() {
      abort?.abort()
      killActiveHandBrake()
    },
    busyKey(k) {
      if (k.name === "escape" && abort) { abort.abort(); return true }
      return false
    },
    render(ctx) {
      switch (view) {
        case "init": return renderInit(ctx)
        case "scan": return renderScan(ctx)
        case "review": return renderReview(ctx)
        case "progress": return renderProgress(ctx)
      }
    },
    async key(k, ctx) {
      const n = k.name
      if (view === "init") {
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < INIT_FIELDS.length) { sel++; return true }
        if (n === "return") {
          if (sel === INIT_FIELDS.length) {
            episodes = []
            go("scan", ctx)
            await scan(ctx)
            return true
          }
          const f = INIT_FIELDS[sel]
          ctx.startEdit(`tv:${f.id}`, f.get(ctx), (v) => { f.set(ctx, v.trim()); ctx.setStatus("Updated!") })
          return true
        }
        return false
      }

      if (view === "scan") {
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < episodes.length - 1) { sel++; return true }
        if (n === "return") {
          if (!episodes.length) { await scan(ctx); return true }
          await identify(ctx)
          return true
        }
        if (n === "m" && episodes.length) {
          if (!show.title && hint.title) { show.title = sanitizeTitle(hint.title); show.year = hint.year }
          for (const e of episodes) if (e.status === "pending") e.status = "title-resolved"
          go("review", ctx)
          return true
        }
        if (n === "r") { episodes = []; await scan(ctx); return true }
        if (n === "escape") { go("init", ctx); return true }
        return false
      }

      if (view === "review") {
        const e = episodes[sel]
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < episodes.length - 1) { sel++; return true }
        if (n === "escape") { go("scan", ctx); return true }
        if (n === "return") {
          const problem = validateForProcessing(episodes, show)
          if (problem) { ctx.setError(problem); return true }
          for (const x of episodes) if (!x.skip && x.status !== "done") x.status = "ready"
          go("progress", ctx)
          return true
        }
        if (n === "n") {
          ctx.startEdit("tv:show", show.title, async (v) => {
            show.title = sanitizeTitle(v); showEdited = true
            await reverify(ctx, true)
          })
          return true
        }
        if (n === "y") {
          ctx.startEdit("tv:year", show.year, async (v) => {
            show.year = v.replace(/[^\d]/g, "").slice(0, 4); showEdited = true
            await reverify(ctx, true)
          })
          return true
        }
        if (n === "a") { await identify(ctx); return true }
        if (n === "v") { await reverify(ctx, true); return true }
        if (!e) return false
        if (n === "x") { e.skip = !e.skip; e.status = e.skip ? "skipped" : "title-resolved"; return true }
        if (n === "f") { e.confirmedFormat = FORMATS[(FORMATS.indexOf(e.confirmedFormat) + 1) % FORMATS.length]; return true }
        if (n === "m") {
          if (!e.originalPath.toLowerCase().endsWith(".mkv")) { ctx.setStatus("Already MP4 (no conversion needed)"); return true }
          e.conversionMode = CONVERSION_MODES[(CONVERSION_MODES.indexOf(e.conversionMode) + 1) % CONVERSION_MODES.length]
          return true
        }
        if (n === "t") {
          const idx = sel
          ctx.startEdit("tv:title", e.episodeTitle, (v) => {
            const ep = episodes[idx]
            ep.episodeTitle = sanitizeTitle(v); ep.titleEdited = true
            ctx.setStatus("Updated!")
          })
          return true
        }
        if (n === "e") {
          const idx = sel
          ctx.startEdit("tv:code", e.episode !== undefined ? episodeCode(e.season, e.episode, e.episodeEnd) : (hint.season ? `S${hint.season.padStart(2, "0")}E` : ""), async (v) => {
            const ep = episodes[idx]
            const parsed = parseEpisodeInput(v, ep.season ?? (hint.season ? parseInt(hint.season, 10) : undefined))
            if (!parsed) throw new Error(`Not an episode: "${v}" (use S01E03, 1x03 or S01E03-E04)`)
            ep.season = parsed.season; ep.episode = parsed.episode; ep.episodeEnd = parsed.episodeEnd
            ep.skip = false; ep.status = "title-resolved"; ep.titleEdited = ep.titleEdited && !!ep.episodeTitle
            if (ctx.config.tmdbApiKey && show.tmdbId) {
              if (!ep.titleEdited) ep.episodeTitle = ""
              await reverify(ctx)
            }
            ctx.setStatus("Updated!")
          })
          return true
        }
        const seq = k.sequence
        if ((seq === "+" || seq === "-" || n === "+" || n === "-") && e.episode !== undefined) {
          const delta = seq === "-" || n === "-" ? -1 : 1
          const next = e.episode + delta
          if (next < 0) return true
          const span = (e.episodeEnd ?? e.episode) - e.episode
          e.episode = next
          e.episodeEnd = span > 0 ? next + span : undefined
          if (!e.titleEdited && ctx.config.tmdbApiKey && show.tmdbId) e.episodeTitle = ""
          await reverify(ctx)
          return true
        }
        return false
      }

      if (view === "progress") {
        if (n === "return") {
          if (finished) { reset(); ctx.goHome(); return true }
          await process(ctx)
          return true
        }
        if (n === "escape") { if (!finished) go("review", ctx); else { reset(); ctx.goHome() } return true }
        return false
      }
      return false
    },
  }
}
