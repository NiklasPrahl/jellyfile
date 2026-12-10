import { existsSync } from "node:fs"
import type { MovieFile } from "../types"
import type { Ctx, Key, Mode } from "./mode"
import { C, FORMATS, fmtLabel, MODE_LABELS, CONVERSION_MODES } from "../ui/theme"
import {
  txt, cell, growCell, row, spacer, heading, centered, tableHeader, windowStart, progressBar,
  fieldRow, button, statusIcon, type Node,
} from "../ui/kit"
import { scanDirectory } from "../services/scanner"
import { resolveTitles } from "../services/titles"
import { matchTmdb, matchMovie } from "../services/artwork"
import { TMDB_ATTRIBUTION } from "../services/tmdb"
import { sanitizeTitle } from "../services/naming"
import { runPipeline } from "../services/pipeline"
import { killActiveHandBrake } from "../services/handbrake"

/**
 * Movie mode (the original Jellyfile flow):
 * init (directories) → 1. scan + AI titles → 2. review & edit → 3. process.
 */

type View = "init" | "scan" | "review" | "progress"

export function createMoviesMode(): Mode {
  let movies: MovieFile[] = []
  let view: View = "init"
  let sel = 0
  let procIdx = -1
  let procPct = 0
  let finished = false
  let abort: AbortController | null = null

  const INIT_FIELDS = [
    { key: "sourceDir" as const, label: "Input Directory" },
    { key: "outputDir" as const, label: "Output Directory" },
  ]

  function reset() {
    movies = []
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

  // ── Views ───────────────────────────────────────────────────────────────
  function renderInit(ctx: Ctx): Node[] {
    const out: Node[] = [
      centered("Movie folder", C.text, true, ctx.width),
      centered("Verify your directories to get started.", C.dim, false, ctx.width),
    ]
    if (ctx.config.tmdbApiKey) out.push(centered(TMDB_ATTRIBUTION, C.dim, false, ctx.width))
    out.push(spacer(1))
    INIT_FIELDS.forEach((f, i) => {
      out.push(fieldRow(f.label, String(ctx.config[f.key] ?? ""), {
        selected: sel === i,
        editing: ctx.editValue(`movies:${f.key}`),
        labelWidth: 22,
        valueWidth: Math.max(10, ctx.width - 26),
      }))
    })
    out.push(spacer(1))
    out.push(button("START SCAN", sel === INIT_FIELDS.length))
    return out
  }

  function renderScan(ctx: Ctx): Node[] {
    const out: Node[] = [heading("Step 1: Scan Source Directory", movies.length ? "Enter Review · R Rescan · Esc Back" : "Enter Scan · Esc Back", ctx.width)]
    if (!movies.length) {
      out.push(spacer(2), centered(ctx.busy ? "Scanning…" : "Press ENTER to scan.", C.accent, false, ctx.width))
      return out
    }
    out.push(spacer(1), ...tableHeader([
      { w: 12, label: "SIZE" }, { w: 14, label: "FORMAT" }, { w: 7, label: "YEAR" }, { w: "grow", label: "TITLE" },
    ], ctx.width))
    const visible = Math.max(3, ctx.rows - 5)
    const start = windowStart(sel, movies.length, visible)
    movies.slice(start, start + visible).forEach((m, i) => {
      const isSel = start + i === sel
      const rc = isSel ? C.accent : C.text
      const err = m.status === "error"
      out.push(row([
        cell(12, m.sizeHuman, isSel ? C.accent : C.green),
        cell(14, fmtLabel(m.confirmedFormat), rc),
        cell(7, m.resolvedYear || "----", rc),
        growCell(err ? `✗ ${m.resolvedTitle} – ${m.error || "error"}` : m.resolvedTitle, ctx.width - 36, err ? C.red : rc),
      ], { selected: isSel }))
    })
    if (movies.length > visible) out.push(txt(`Scrolling: ${sel + 1}/${movies.length}`, C.dim))
    return out
  }

  function tmdbCell(m: MovieFile, maxLen: number): { text: string; color: string } {
    if (m.tmdbId) {
      const withYear = "✓ " + (m.tmdbTitle || "") + (m.tmdbYear ? ` (${m.tmdbYear})` : "")
      return { text: withYear, color: C.green }
    }
    if (m.tmdbChecked) return { text: "✗ no match", color: C.red }
    return { text: "- not checked", color: C.dim }
  }

  function renderReview(ctx: Ctx): Node[] {
    const hasTmdb = Boolean(ctx.config.tmdbApiKey)
    const fixed = 4 + 13 + 6 + 8
    const avail = ctx.width - fixed
    const tmdbWidth = hasTmdb ? Math.min(26, Math.max(15, Math.floor(avail * 0.4))) : 0
    const titleWidth = Math.max(10, avail - tmdbWidth)
    const scrollInfo = movies.length > 6 ? `[${sel + 1}/${movies.length}] ` : ""
    const out: Node[] = [heading("Step 2: Review & Edit", `${scrollInfo}[F]mt [M]ode [T]itle [Y]ear · Enter Next`, ctx.width), spacer(1)]
    const cols = [
      { w: 4, label: "#" }, { w: 13, label: "FORMAT" }, { w: 6, label: "YEAR" }, { w: 8, label: "MODE" },
      { w: titleWidth, label: "TITLE" },
    ]
    if (hasTmdb) cols.push({ w: tmdbWidth, label: "TMDB MATCH" })
    out.push(...tableHeader(cols, ctx.width))

    const visible = Math.max(3, ctx.rows - 5)
    const start = windowStart(sel, movies.length, visible)
    movies.slice(start, start + visible).forEach((m, i) => {
      const idx = start + i
      const isSel = idx === sel
      const rc = isSel ? C.accent : C.text
      const editTitle = isSel ? ctx.editValue("movies:title") : null
      const editYear = isSel ? ctx.editValue("movies:year") : null
      const cells: Node[] = [
        cell(4, (isSel ? "▸" : " ") + (idx + 1), rc),
        cell(13, fmtLabel(m.confirmedFormat), rc),
        cell(6, editYear !== null ? editYear + "_" : m.resolvedYear || "----", editYear !== null ? C.green : rc),
        cell(8, `(${MODE_LABELS[m.conversionMode]})`, rc),
        cell(titleWidth, editTitle !== null ? editTitle + "_" : m.resolvedTitle, editTitle !== null ? C.green : m.status === "error" ? C.red : rc),
      ]
      if (hasTmdb) {
        const c = tmdbCell(m, tmdbWidth)
        cells.push(cell(tmdbWidth, c.text, c.color))
      }
      out.push(row(cells, { selected: isSel }))
    })
    return out
  }

  function renderProgress(ctx: Ctx): Node[] {
    const out: Node[] = [heading("Step 3: Processing", ctx.busy ? "" : finished ? "Enter Menu · Esc Back" : "Enter Start · Esc Back", ctx.width), spacer(1)]
    out.push(...tableHeader([
      { w: 4, label: "!" }, { w: 13, label: "STATUS" }, { w: 14, label: "FORMAT" }, { w: 7, label: "YEAR" }, { w: "grow", label: "TITLE" },
    ], ctx.width))
    const visible = Math.max(2, ctx.rows - 9)
    const start = windowStart(Math.max(0, procIdx), movies.length, visible)
    for (const m of movies.slice(start, start + visible)) {
      const { icon, color } = statusIcon(m.status)
      out.push(row([
        cell(4, icon, color), cell(13, m.status.toUpperCase(), color), cell(14, fmtLabel(m.confirmedFormat), color),
        cell(7, m.resolvedYear || "----", color), growCell(m.resolvedTitle, ctx.width - 40, color),
      ]))
    }
    out.push(spacer(1))
    if (ctx.busy && procIdx >= 0 && movies[procIdx]) {
      out.push(centered(`Processing: ${movies[procIdx].resolvedTitle}`, C.yellow, true, ctx.width))
      out.push(centered(`${progressBar(procPct, 40)} ${Math.round(procPct)}%`, C.accent, false, ctx.width))
    } else if (finished) {
      const errors = movies.filter((m) => m.status === "error").length
      out.push(centered(errors ? `Finished with ${errors} error(s) – see pipeline_error.log` : "All processing tasks completed!", errors ? C.yellow : C.green, true, ctx.width))
    } else if (!ctx.busy) {
      out.push(centered("Press ENTER to start processing.", C.accent, true, ctx.width))
    }
    return out
  }

  // ── Actions ─────────────────────────────────────────────────────────────
  async function scan(ctx: Ctx) {
    const dir = ctx.config.sourceDir
    if (!dir || !existsSync(dir)) { ctx.setError(`Input directory not found: ${dir || "(not set)"}`); return }
    abort = new AbortController()
    const signal = abort.signal
    await ctx.runBusy("Scanning...", async () => {
      ctx.setStatus("Scanning...")
      movies = scanDirectory(dir, ctx.config)
      sel = 0
      if (!movies.length) { ctx.setError("No MKV/MP4 files found!"); return }
      ctx.setStatus("Resolving titles... [Esc = abort]"); ctx.render()
      try {
        await resolveTitles(movies, ctx.config, {
          onProgress: (i, n) => { ctx.setStatus(`Resolving: ${i}/${n}`); ctx.render() },
          onRetry: (s, attempt) => { ctx.setStatus(`AI overloaded – retry #${attempt} in ${s}s [Esc = abort]`); ctx.render() },
          signal,
        })
      } catch (e) {
        // keep the scanned files: titles can be entered by hand in the review step
        ctx.setError(e instanceof Error ? e.message : String(e))
        for (const m of movies) if (m.status === "error") m.status = "title-resolved"
        return
      }
      if (ctx.config.tmdbApiKey) {
        ctx.setStatus("Matching TMDB..."); ctx.render()
        await matchTmdb(movies, ctx.config, (i, n) => { ctx.setStatus(`TMDB: ${i}/${n}`); ctx.render() })
      }
      ctx.setStatus("Scan complete.")
    })
    abort = null
  }

  async function commitTitleOrYear(ctx: Ctx, idx: number, field: "title" | "year", value: string) {
    const m = movies[idx]
    if (!m) return
    if (field === "title") m.resolvedTitle = sanitizeTitle(value)
    else m.resolvedYear = value.trim()
    m.tmdbChecked = false
    if (m.status === "error") { m.status = "title-resolved"; m.error = undefined }
    if (ctx.config.tmdbApiKey) {
      await ctx.runBusy("Matching TMDB...", async () => {
        ctx.setStatus("Matching TMDB...")
        await matchMovie(m, ctx.config)
        ctx.setStatus("Updated!")
      })
    } else {
      ctx.setStatus("Updated!")
    }
  }

  async function process(ctx: Ctx) {
    const ready = movies.filter((m) => m.status === "ready" || m.status === "title-resolved")
    if (!ready.length) { ctx.setError("No movies ready."); return }
    await ctx.runBusy("Processing...", async () => {
      ctx.setStatus("")
      await runPipeline(movies, ctx.config, (updated, idx, pct) => {
        movies = updated; procIdx = idx; procPct = pct; ctx.render()
      })
      finished = true
      ctx.setStatus("All done!")
    })
  }

  // ── Mode ────────────────────────────────────────────────────────────────
  return {
    id: "movies",
    subtitle: "Movie Disc Digitization Pipeline",
    settingsGroup: "movies",
    steps: [
      { id: "scan", label: "SCAN", icon: "🔍" },
      { id: "review", label: "REVIEW", icon: "✅" },
      { id: "progress", label: "PROCESS", icon: "🍹" },
    ],
    currentStep: () => view,
    doneSteps: () => {
      if (view === "review") return ["scan"]
      if (view === "progress") return finished ? ["scan", "review", "progress"] : ["scan", "review"]
      return []
    },
    enter(ctx, opts) {
      if (opts?.reset || finished) reset()
      if (typeof opts?.sourceDir === "string") ctx.config.sourceDir = opts.sourceDir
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
          if (sel === INIT_FIELDS.length) { go("scan", ctx); return true }
          const f = INIT_FIELDS[sel]
          ctx.startEdit(`movies:${f.key}`, String(ctx.config[f.key] ?? ""), (v) => {
            ctx.config[f.key] = v.trim()
            ctx.saveConfig()
            ctx.setStatus("Updated!")
          })
          return true
        }
        return false
      }

      if (view === "scan") {
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < movies.length - 1) { sel++; return true }
        if (n === "return") {
          if (movies.length) { go("review", ctx); return true }
          await scan(ctx)
          return true
        }
        if (n === "r") { movies = []; await scan(ctx); return true }
        if (n === "escape") { go("init", ctx); return true }
        return false
      }

      if (view === "review") {
        const m = movies[sel]
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < movies.length - 1) { sel++; return true }
        if (n === "f" && m) { m.confirmedFormat = FORMATS[(FORMATS.indexOf(m.confirmedFormat) + 1) % FORMATS.length]; return true }
        if (n === "m" && m) {
          if (m.originalPath.toLowerCase().endsWith(".mp4")) { ctx.setStatus("Already MP4 (no conversion needed)"); return true }
          m.conversionMode = CONVERSION_MODES[(CONVERSION_MODES.indexOf(m.conversionMode) + 1) % CONVERSION_MODES.length]
          return true
        }
        if (n === "t" && m) { const idx = sel; ctx.startEdit("movies:title", m.resolvedTitle, (v) => commitTitleOrYear(ctx, idx, "title", v)); return true }
        if (n === "y" && m) { const idx = sel; ctx.startEdit("movies:year", m.resolvedYear, (v) => commitTitleOrYear(ctx, idx, "year", v)); return true }
        if (n === "return") {
          for (const x of movies) if (x.status === "title-resolved" || x.status === "pending" || x.status === "error") x.status = "ready"
          go("progress", ctx)
          return true
        }
        if (n === "escape") { go("scan", ctx); return true }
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
