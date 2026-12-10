import { existsSync } from "node:fs"
import type { MusicTrack } from "../types"
import type { Ctx, Mode } from "./mode"
import { C } from "../ui/theme"
import {
  txt, cell, growCell, row, spacer, heading, centered, tableHeader, windowStart, progressBar,
  fieldRow, button, statusIcon, clip, type Node,
} from "../ui/kit"
import { scanMusic, computeTargets, findMusicConflicts, albumKey, runMusicCopy } from "../services/music"
import { sanitizeTitle } from "../services/naming"

/**
 * EXPERIMENTAL music mode: init → 1. scan & review tags (edit gaps) → 2. copy into the
 * Jellyfin music layout. Source files are never changed.
 */

type View = "init" | "review" | "progress"

export function createMusicMode(): Mode {
  let tracks: MusicTrack[] = []
  let view: View = "init"
  let sel = 0
  let procIdx = -1
  let finished = false

  type InitField = { id: "musicSourceDir" | "musicOutputDir"; label: string }
  const INIT_FIELDS: InitField[] = [
    { id: "musicSourceDir", label: "Music Input Directory" },
    { id: "musicOutputDir", label: "Music Output Directory" },
  ]

  function reset() {
    tracks = []; view = "init"; sel = 0; procIdx = -1; finished = false
  }

  function go(v: View, ctx: Ctx) { view = v; sel = 0; ctx.setStatus("") }

  const active = () => tracks.filter((t) => t.status !== "skipped")

  // ── Views ───────────────────────────────────────────────────────────────
  function renderInit(ctx: Ctx): Node[] {
    const out: Node[] = [
      centered("Music (experimental)", C.text, true, ctx.width),
      centered("Reads the tags, fills gaps from folder names and copies into Artist/Album (Year)/.", C.dim, false, ctx.width),
      centered("Source files are never changed or moved.", C.dim, false, ctx.width),
      spacer(1),
    ]
    INIT_FIELDS.forEach((f, i) => {
      out.push(fieldRow(f.label, ctx.config[f.id], {
        selected: sel === i, editing: ctx.editValue(`music:${f.id}`), labelWidth: 24, valueWidth: Math.max(10, ctx.width - 28),
      }))
    })
    out.push(spacer(1), button("START SCAN", sel === INIT_FIELDS.length))
    return out
  }

  function renderReview(ctx: Ctx): Node[] {
    const conflicts = findMusicConflicts(tracks)
    const conflictIds = new Set([...conflicts.values()].flat().map((t) => t.id))
    const albums = new Set(active().map(albumKey)).size
    const out: Node[] = [
      heading(`Step 1: Tags · ${tracks.length} tracks · ${albums} album(s)`, "Enter Copy · R Rescan · Esc Back", ctx.width),
      txt(clip("[T]itle [N]o. [X]skip · album-wide: [A]lbum [B] album artist [Y]ear", ctx.width), C.dim),
      spacer(1),
      ...tableHeader([
        { w: 4, label: "#" }, { w: 22, label: "ALBUM ARTIST" }, { w: 24, label: "ALBUM" }, { w: 6, label: "YEAR" },
        { w: 6, label: "NO." }, { w: "grow", label: "TITLE" }, { w: 16, label: "MISSING" },
      ], ctx.width),
    ]
    const visible = Math.max(3, ctx.rows - 9)
    const start = windowStart(sel, tracks.length, visible)
    tracks.slice(start, start + visible).forEach((t, i) => {
      const idx = start + i
      const isSel = idx === sel
      const skipped = t.status === "skipped"
      const rc = skipped ? C.dim : isSel ? C.accent : C.text
      const miss = skipped ? "skip" : conflictIds.has(t.id) ? "duplicate!" : t.missing.join(",")
      out.push(row([
        cell(4, (isSel ? "▸" : " ") + (idx + 1), rc),
        cell(22, t.albumArtist || t.artist || "?", t.albumArtist || t.artist ? rc : C.red),
        cell(24, t.album || "?", t.album ? rc : C.red),
        cell(6, t.year || "-", t.year ? rc : C.yellow),
        cell(6, t.track ? `${t.disc > 1 ? t.disc + "-" : ""}${t.track}` : "-", t.track ? rc : C.yellow),
        growCell(t.title || "?", ctx.width - 4 - 22 - 24 - 6 - 6 - 16 - 4, t.title ? rc : C.red),
        cell(16, miss || "✓", conflictIds.has(t.id) ? C.red : miss && !skipped ? C.yellow : C.green),
      ], { selected: isSel }))
    })
    const cur = tracks[sel]
    if (cur) {
      out.push(spacer(1))
      out.push(txt(clip(`From: ${cur.originalName}`, ctx.width), C.dim))
      out.push(txt(clip(`To:   ${cur.targetRel}`, ctx.width), cur.status === "skipped" ? C.dim : C.green))
    }
    return out
  }

  function renderProgress(ctx: Ctx): Node[] {
    const list = active()
    const done = list.filter((t) => t.status === "done" || t.status === "error").length
    const out: Node[] = [heading("Step 2: Copy", ctx.busy ? "" : finished ? "Enter Menu" : "Enter Start · Esc Back", ctx.width), spacer(1)]
    const visible = Math.max(3, ctx.rows - 6)
    const start = windowStart(Math.max(0, procIdx), tracks.length, visible)
    tracks.slice(start, start + visible).forEach((t) => {
      if (t.status === "skipped") return
      const st = statusIcon(t.status)
      out.push(row([
        cell(4, st.icon, st.color),
        growCell(t.targetRel + (t.error ? `  (${t.error})` : ""), ctx.width - 6, t.status === "error" ? C.red : t.error ? C.yellow : C.text),
      ]))
    })
    out.push(spacer(1))
    if (ctx.busy || finished) {
      const pct = list.length ? (done / list.length) * 100 : 100
      out.push(centered(`${progressBar(pct, 40)} ${done}/${list.length}`, C.accent, false, ctx.width))
    }
    if (finished) {
      const errors = list.filter((t) => t.status === "error").length
      const existed = list.filter((t) => t.error && t.status === "done").length
      out.push(centered(
        errors ? `Finished with ${errors} error(s) – see pipeline_error.log` : `Done → ${ctx.config.musicOutputDir}${existed ? ` (${existed} already existed)` : ""}`,
        errors ? C.yellow : C.green, true, ctx.width))
    } else if (!ctx.busy) {
      out.push(centered(`Press ENTER to copy ${list.length} tracks to ${ctx.config.musicOutputDir}.`, C.accent, true, ctx.width))
    }
    return out
  }

  // ── Actions ─────────────────────────────────────────────────────────────
  async function scan(ctx: Ctx) {
    const dir = ctx.config.musicSourceDir
    if (!dir || !existsSync(dir)) { ctx.setError(`Music input directory not found: ${dir || "(not set)"}`); return }
    await ctx.runBusy("Scanning...", async () => {
      tracks = await scanMusic(dir, ctx.config, (i, n) => { ctx.setStatus(`Reading tags: ${i}/${n}`); ctx.render() })
      if (!tracks.length) { ctx.setError("No audio files found!"); return }
      go("review", ctx)
      const gaps = tracks.filter((t) => t.missing.some((m) => m !== "year")).length
      ctx.setStatus(gaps ? `${gaps} track(s) with missing tags (red/yellow)` : `${tracks.length} tracks – tags look complete`)
    })
  }

  /** Applies a change to every track of the selected track's album. */
  function editAlbum(ctx: Ctx, id: string, label: string, get: (t: MusicTrack) => string, set: (t: MusicTrack, v: string) => void) {
    const t = tracks[sel]
    if (!t) return
    const key = albumKey(t)
    ctx.startEdit(`music:${id}`, get(t), (v) => {
      const group = tracks.filter((x) => albumKey(x) === key)
      for (const x of group) set(x, v)
      computeTargets(tracks, ctx.config)
      ctx.setStatus(`${label} updated for ${group.length} track(s)`)
    })
  }

  // ── Mode ────────────────────────────────────────────────────────────────
  return {
    id: "music",
    subtitle: "Music (experimental)",
    settingsGroup: "music",
    steps: [
      { id: "review", label: "TAGS", icon: "🏷" },
      { id: "progress", label: "COPY", icon: "🎵" },
    ],
    currentStep: () => view,
    doneSteps: () => (view === "progress" ? (finished ? ["review", "progress"] : ["review"]) : []),
    enter(_ctx, opts) {
      if (opts?.reset || finished) reset()
    },
    render(ctx) {
      switch (view) {
        case "init": return renderInit(ctx)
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
          if (sel === INIT_FIELDS.length) { await scan(ctx); return true }
          const f = INIT_FIELDS[sel]
          ctx.startEdit(`music:${f.id}`, ctx.config[f.id], (v) => { ctx.config[f.id] = v.trim(); ctx.saveConfig(); ctx.setStatus("Updated!") })
          return true
        }
        return false
      }
      if (view === "review") {
        const t = tracks[sel]
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < tracks.length - 1) { sel++; return true }
        if (n === "escape") { go("init", ctx); return true }
        if (n === "r") { await scan(ctx); return true }
        if (n === "return") {
          const conflicts = findMusicConflicts(tracks)
          if (conflicts.size) {
            const [first] = conflicts.values()
            ctx.setError(`Two tracks would get the same name: ${first[0].targetRel} – fix the track number/title or skip one (X)`)
            return true
          }
          if (!active().length) { ctx.setError("All tracks are skipped"); return true }
          for (const x of active()) if (x.status !== "done") { x.status = "ready"; x.error = undefined }
          procIdx = -1
          go("progress", ctx)
          return true
        }
        if (!t) return false
        if (n === "x") { t.status = t.status === "skipped" ? "pending" : "skipped"; return true }
        if (n === "t") {
          const idx = sel
          ctx.startEdit("music:title", t.title, (v) => { tracks[idx].title = sanitizeTitle(v); computeTargets(tracks, ctx.config); ctx.setStatus("Updated!") })
          return true
        }
        if (n === "n") {
          const idx = sel
          ctx.startEdit("music:track", t.track ? `${t.disc > 1 ? t.disc + "-" : ""}${t.track}` : "", (v) => {
            const m = v.trim().match(/^(?:(\d+)\s*[-.]\s*)?(\d+)$/)
            if (!m) throw new Error(`Not a track number: "${v}" (use 3 or 2-03 for disc 2)`)
            const x = tracks[idx]
            if (m[1]) x.disc = parseInt(m[1], 10)
            x.track = parseInt(m[2], 10)
            computeTargets(tracks, ctx.config)
            ctx.setStatus("Updated!")
          })
          return true
        }
        if (n === "a") { editAlbum(ctx, "album", "Album", (x) => x.album, (x, v) => { x.album = sanitizeTitle(v) }); return true }
        if (n === "b") { editAlbum(ctx, "albumartist", "Album artist", (x) => x.albumArtist || x.artist, (x, v) => { x.albumArtist = sanitizeTitle(v) }); return true }
        if (n === "y") {
          editAlbum(ctx, "year", "Year", (x) => x.year, (x, v) => {
            const y = v.replace(/[^\d]/g, "")
            if (y && y.length !== 4) throw new Error(`Not a year: "${v}"`)
            x.year = y
          })
          return true
        }
        return false
      }
      if (view === "progress") {
        if (ctx.busy) return false
        if (n === "return") {
          if (finished) { reset(); ctx.goHome(); return true }
          await ctx.runBusy("Copying...", async () => {
            await runMusicCopy(tracks, ctx.config, (i) => { procIdx = i; ctx.render() })
            finished = true
            ctx.setStatus("All done!")
          })
          return true
        }
        if (n === "escape") { if (!finished) go("review", ctx); else { reset(); ctx.goHome() } return true }
        return false
      }
      return false
    },
  }
}
