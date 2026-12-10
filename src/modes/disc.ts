import type { DiscInfo, DiscKind, DiscTitle, DriveInfo } from "../types"
import type { Ctx, Mode } from "./mode"
import { C } from "../ui/theme"
import {
  txt, cell, growCell, row, spacer, heading, centered, tableHeader, windowStart, progressBar, clip, fmtDuration, type Node,
} from "../ui/kit"
import {
  listDrives, readDisc, ripTitle, checkRippedTracks, ejectDisc, defaultSelection, discLabel, ripTargetDir,
  titleAudioLangs, titleSubLangs, killActiveMakemkv, readSelectionRule, ruleDropsTracks, writeAllTracksRule,
  makemkvSettingsPath, ALL_TRACKS_RULE,
} from "../services/makemkv"
import { mkdirSync, rmSync } from "node:fs"
import { basename } from "node:path"
import { logError, errMsg } from "../services/log"

/**
 * Disc ripping (ARM-like): 1. insert disc (drive polling) → 2. choose titles (good defaults,
 * all languages) → 3. rip with MakeMKV → next disc, or hand the rips to the Movie/TV mode.
 */

type View = "drive" | "titles" | "rip"

interface RipLogEntry {
  disc: string
  kind: DiscKind
  title: string
  file?: string
  ok: boolean
  note: string
}

// macOS asks diskutil (instant); elsewhere makemkvcon has to open the drive, so poll rarely
const POLL_MS = process.platform === "darwin" ? 4000 : 30_000

export function createDiscMode(): Mode {
  let view: View = "drive"
  let drives: DriveInfo[] = []
  let driveSel = 0
  let driveError = ""
  let polling: ReturnType<typeof setInterval> | null = null
  let pollInFlight = false
  let pollPromise: Promise<void> | null = null
  let disc: DiscInfo | null = null
  let drive: DriveInfo | null = null
  let kind: DiscKind | null = null
  let selected = new Set<number>()
  let sel = 0
  let ripIdx = -1
  let ripPct = 0
  let ripOp = ""
  let ripQueue: DiscTitle[] = []
  let ripDone = false
  let cancelled = false
  let ripRequestedAbort = false
  let confirmRule = false
  const log: RipLogEntry[] = []
  let results = new Map<number, RipLogEntry>()
  let ctxRef: Ctx | null = null

  const currentKind = (ctx: Ctx): DiscKind => kind ?? ctx.config.discKind

  // ── Drive polling ─────────────────────────────────────────────────────────
  function poll(ctx: Ctx): Promise<void> {
    if (pollInFlight || ctx.busy || view !== "drive") return pollPromise ?? Promise.resolve()
    pollPromise = doPoll(ctx)
    return pollPromise
  }

  async function doPoll(ctx: Ctx) {
    pollInFlight = true
    try {
      const r = await listDrives(ctx.config)
      drives = r.drives
      driveError = r.error || ""
      if (driveSel >= drives.length) driveSel = Math.max(0, drives.length - 1)
      // prefer a drive that has a disc
      if (!drives[driveSel]?.hasDisc) {
        const withDisc = drives.findIndex((d) => d.hasDisc)
        if (withDisc >= 0) driveSel = withDisc
      }
    } catch (e) {
      driveError = errMsg(e)
    } finally {
      pollInFlight = false
      if (view === "drive") ctx.render()
    }
  }

  function startPolling(ctx: Ctx) {
    stopPolling()
    void poll(ctx)
    polling = setInterval(() => void poll(ctx), POLL_MS)
  }

  function stopPolling() {
    if (polling) clearInterval(polling)
    polling = null
  }

  function toDrive(ctx: Ctx) {
    view = "drive"
    disc = null
    drive = null
    sel = 0
    confirmRule = false
    startPolling(ctx)
  }

  // ── Views ───────────────────────────────────────────────────────────────
  function ruleWarning(): string | null {
    try {
      return ruleDropsTracks(readSelectionRule()) ? "Your MakeMKV selection rule drops tracks – press A to keep ALL languages/subtitles" : null
    } catch { return null }
  }

  function renderDrive(ctx: Ctx): Node[] {
    const k = currentKind(ctx)
    const target = k === "tv" ? `${ctx.config.tvSourceDir}/<disc name>` : ctx.config.sourceDir
    const out: Node[] = [
      heading("Step 1: Insert a disc", "↑↓ Drive · Enter Read disc · K Movie/TV · R Refresh", ctx.width),
      txt(clip(`Disc type: ${k === "tv" ? "TV episodes" : "Movie"} → ${target}`, ctx.width), C.dim),
      spacer(1),
    ]
    if (driveError) out.push(txt(clip("✗ " + driveError, ctx.width), C.red))
    else if (!drives.length) {
      // macOS lists an optical drive only while a disc is in it
      out.push(txt(pollInFlight ? "Looking for drives…" : process.platform === "darwin" ? "No disc found – insert one (it shows up here within a few seconds)." : "No optical drive found.", C.dim))
    }
    drives.forEach((d, i) => {
      const isSel = i === driveSel
      const state = d.hasDisc ? d.discName || "(disc)" : d.state === 1 ? "(tray open)" : "(empty)"
      out.push(row([
        cell(4, isSel ? "▸" : " ", C.accent),
        cell(Math.min(40, Math.floor(ctx.width * 0.4)), d.driveName, isSel ? C.accent : C.text),
        growCell(state, ctx.width - 50, d.hasDisc ? C.green : C.dim, d.hasDisc),
      ], { selected: isSel }))
    })
    out.push(spacer(1))
    const warn = ruleWarning()
    if (confirmRule) {
      out.push(txt(clip(`Set MakeMKV rule "${ALL_TRACKS_RULE}" in ${makemkvSettingsPath()}?`, ctx.width), C.yellow, true))
      out.push(txt("A backup is kept (settings.conf.jellyfile-backup). Press Y to confirm, any other key to cancel.", C.yellow))
    } else if (warn) {
      out.push(txt(clip("⚠ " + warn, ctx.width - 2), C.yellow)) // ⚠ is two cells wide
    }
    if (log.length) {
      out.push(spacer(1), txt(`Ripped this session: ${log.filter((l) => l.ok).length} title(s) · P Process them now`, C.accent, true))
      const visible = Math.max(1, ctx.rows - out.length - 1)
      for (const l of log.slice(-visible)) {
        out.push(row([
          cell(3, l.ok ? "✓" : "✗", l.ok ? C.green : C.red),
          cell(34, l.note, l.ok && !l.note.startsWith("!") ? C.dim : C.yellow),
          growCell(l.file ? basename(l.file) : `${l.disc} · ${l.title}`, ctx.width - 40, l.ok ? C.text : C.red),
        ]))
      }
    }
    return out
  }

  function streamSummary(t: DiscTitle): string {
    const a = t.streams.filter((s) => s.type === "audio").map((s) => `${s.lang || "?"} ${s.codec}${s.channels ? " " + s.channels : ""}`)
    const s = t.streams.filter((x) => x.type === "subtitle").map((x) => x.lang || "?")
    return `Audio: ${a.join(", ") || "-"} · Subs: ${s.join(",") || "-"} · ${t.sourceFile}${t.segmentMap ? ` [${t.segmentMap}]` : ""}`
  }

  function renderTitles(ctx: Ctx): Node[] {
    if (!disc) return []
    const k = currentKind(ctx)
    const out: Node[] = [
      heading(`Step 2: Titles · ${discLabel(disc, drive ?? undefined)}`, "Space Toggle · K Movie/TV · Enter Rip · Esc Back", ctx.width),
      txt(clip(`${disc.type || "Disc"} · ${disc.titles.length} titles ≥ ${ctx.config.discMinLengthSec}s · type: ${k === "tv" ? "TV episodes" : "Movie"} → ${ripTargetDir(k, discLabel(disc, drive ?? undefined), ctx.config)}`, ctx.width), C.dim),
      spacer(1),
    ]
    out.push(...tableHeader([
      { w: 4, label: "" }, { w: 5, label: "#" }, { w: 10, label: "DURATION" }, { w: 10, label: "SIZE" }, { w: 5, label: "CH" },
      { w: 18, label: "AUDIO" }, { w: 14, label: "SUBS" }, { w: "grow", label: "SOURCE" },
    ], ctx.width))
    const visible = Math.max(3, ctx.rows - 8)
    const start = windowStart(sel, disc.titles.length, visible)
    disc.titles.slice(start, start + visible).forEach((t, i) => {
      const idx = start + i
      const isSel = idx === sel
      const on = selected.has(t.id)
      const rc = on ? (isSel ? C.accent : C.text) : isSel ? C.accent : C.dim
      out.push(row([
        cell(4, on ? "[x]" : "[ ]", on ? C.green : C.dim, on),
        cell(5, String(t.id), rc),
        cell(10, fmtDuration(t.durationSec), rc),
        cell(10, t.sizeHuman, rc),
        cell(5, String(t.chapters || "-"), rc),
        cell(18, titleAudioLangs(t).join(",") || "-", rc),
        cell(14, titleSubLangs(t).join(",") || "-", rc),
        growCell(t.sourceFile, ctx.width - 70, rc),
      ], { selected: isSel }))
    })
    const cur = disc.titles[sel]
    if (cur) out.push(spacer(1), txt(clip(streamSummary(cur), ctx.width), C.dim))
    const total = disc.titles.filter((t) => selected.has(t.id)).reduce((s, t) => s + t.sizeBytes, 0)
    out.push(txt(`${selected.size} selected · ${(total / 1024 ** 3).toFixed(1)} GB`, selected.size ? C.green : C.yellow))
    return out
  }

  function renderRip(ctx: Ctx): Node[] {
    const out: Node[] = [
      heading(`Step 3: Ripping · ${disc ? discLabel(disc, drive ?? undefined) : ""}`, ctx.busy ? "Esc Cancel" : "Enter Next disc · P Process rips · Esc Menu", ctx.width),
      spacer(1),
    ]
    ripQueue.forEach((t, i) => {
      const entry = results.get(t.id)
      const state = i < ripIdx || (i === ripIdx && ripDone) ? (entry?.ok ? "done" : "error") : i === ripIdx ? "ripping" : "queued"
      const color = state === "done" ? C.green : state === "error" ? C.red : state === "ripping" ? C.yellow : C.dim
      const icon = state === "done" ? "✓" : state === "error" ? "✗" : state === "ripping" ? "◉" : "○"
      out.push(row([
        cell(4, icon, color), cell(10, state.toUpperCase(), color), cell(8, `#${t.id}`, color), cell(10, fmtDuration(t.durationSec), color),
        cell(28, entry?.note ?? "", entry?.note.startsWith("!") ? C.yellow : C.dim),
        growCell(entry?.file ? basename(entry.file) : t.outputFile, ctx.width - 64, color),
      ]))
    })
    out.push(spacer(1))
    if (ctx.busy && ripIdx >= 0) {
      out.push(centered(`${ripOp || "Ripping"} · title ${ripQueue[ripIdx]?.id}`, C.yellow, true, ctx.width))
      out.push(centered(`${progressBar(ripPct, 40)} ${Math.round(ripPct)}%`, C.accent, false, ctx.width))
    } else if (ripDone) {
      const res = [...results.values()]
      const bad = ripQueue.length - res.filter((l) => l.ok).length
      const missing = res.filter((l) => l.ok && l.note.startsWith("!")).length
      const msg = cancelled ? "Ripping cancelled."
        : bad ? `Finished with ${bad} failed title(s) – see pipeline_error.log`
        : missing ? `Done, but ${missing} rip(s) lack audio/subtitle tracks${ruleWarning() ? " – press A on the drive screen to keep all tracks" : ""}`
        : "Disc done – insert the next one and press ENTER."
      out.push(centered(clip(msg, ctx.width), cancelled || bad || missing ? C.yellow : C.green, true, ctx.width))
    }
    return out
  }

  // ── Actions ─────────────────────────────────────────────────────────────
  async function openDisc(ctx: Ctx) {
    const d = drives[driveSel]
    if (!d) { ctx.setError("No drive selected"); return }
    if (!d.hasDisc) { ctx.setError("No disc in this drive"); return }
    stopPolling()
    // never run two makemkvcon instances against the drive at once
    if (pollInFlight && pollPromise) await pollPromise
    await ctx.runBusy("Reading disc...", async () => {
      ctx.setStatus(`Opening ${d.discName || "disc"} – a new Blu-ray can take several minutes...`); ctx.render()
      try {
        disc = await readDisc(ctx.config, d, (msg) => { ctx.setStatus(clip(msg, 80)); ctx.render() })
      } catch (e) {
        startPolling(ctx)
        throw e
      }
      drive = d
      kind = null
      selected = new Set(defaultSelection(disc.titles, currentKind(ctx), ctx.config))
      sel = Math.max(0, disc.titles.findIndex((t) => selected.has(t.id)))
      view = "titles"
      ctx.setStatus(`${disc.titles.length} titles · default selection ready – check it and press ENTER`)
    })
  }

  async function rip(ctx: Ctx) {
    if (!disc || !drive) return
    ripQueue = disc.titles.filter((t) => selected.has(t.id))
    if (!ripQueue.length) { ctx.setError("Select at least one title (Space)"); return }
    const k = currentKind(ctx)
    const label = discLabel(disc, drive)
    const outDir = ripTargetDir(k, label, ctx.config)
    view = "rip"
    ripIdx = -1
    ripDone = false
    cancelled = false
    ripRequestedAbort = false
    results = new Map()
    await ctx.runBusy("Ripping...", async () => {
      mkdirSync(outDir, { recursive: true })
      for (let i = 0; i < ripQueue.length; i++) {
        if (ripRequestedAbort) { cancelled = true; break }
        const t = ripQueue[i]
        ripIdx = i; ripPct = 0; ripOp = ""
        ctx.setStatus(`Ripping title ${t.id} (${i + 1}/${ripQueue.length})...`); ctx.render()
        const r = await ripTitle(ctx.config, drive!.index, t, outDir, label, (pct, op) => { ripPct = pct; ripOp = op; ctx.render() })
        let note = r.error || ""
        let ok = r.ok
        if (r.ok && r.file) {
          const check = await checkRippedTracks(r.file, t, ctx.config)
          note = [note, check.ok ? check.message : `! ${check.message}`].filter(Boolean).join(" · ")
          if (!check.ok) logError(check.message, `Rip track check: ${r.file}`)
        } else {
          logError(r.error, `Rip: ${label} title ${t.id}`)
        }
        let file = r.file
        if (ripRequestedAbort) {
          // a killed rip leaves an incomplete MKV behind: remove it
          cancelled = true; note = "cancelled"; ok = false
          if (file) { try { rmSync(file, { force: true }) } catch {} file = undefined }
        }
        const entry = { disc: label, kind: k, title: `title ${t.id}`, file, ok, note }
        log.push(entry)
        results.set(t.id, entry)
      }
      ripIdx = ripQueue.length - 1
      ripDone = true
      if (!cancelled && ctx.config.discEject === "on") {
        ctx.setStatus("Ejecting disc..."); ctx.render()
        try { await ejectDisc(drive!) } catch (e) { logError(e, "Eject") }
      }
      ctx.setStatus(cancelled ? "Cancelled." : "Disc done.")
    })
  }

  function processRips(ctx: Ctx) {
    const done = log.filter((l) => l.ok)
    if (!done.length) { ctx.setError("Nothing ripped yet"); return }
    const k = done[done.length - 1].kind
    stopPolling()
    if (k === "tv") {
      // TV discs are ripped into tvSourceDir/<disc>: the TV mode scans tvSourceDir recursively
      ctx.openMode("tv", { reset: true })
    } else {
      ctx.openMode("movies", { reset: true, sourceDir: ctx.config.sourceDir })
    }
  }

  // ── Mode ────────────────────────────────────────────────────────────────
  return {
    id: "disc",
    subtitle: "Disc Ripping (MakeMKV)",
    settingsGroup: "disc",
    steps: [
      { id: "drive", label: "INSERT", icon: "💿" },
      { id: "titles", label: "SELECT", icon: "🎯" },
      { id: "rip", label: "RIP", icon: "📼" },
    ],
    currentStep: () => view,
    doneSteps: () => (view === "titles" ? ["drive"] : view === "rip" ? (ripDone ? ["drive", "titles", "rip"] : ["drive", "titles"]) : []),
    enter(ctx) {
      ctxRef = ctx
      if (view === "rip" && ripDone) view = "drive"
      if (view === "drive") startPolling(ctx)
    },
    leave() {
      stopPolling()
    },
    abort() {
      ripRequestedAbort = true
      stopPolling()
      killActiveMakemkv()
    },
    busyKey(k) {
      if (k.name === "escape" && view === "rip") {
        ripRequestedAbort = true
        killActiveMakemkv()
        ctxRef?.setStatus("Cancelling...")
        return true
      }
      return false
    },
    render(ctx) {
      switch (view) {
        case "drive": return renderDrive(ctx)
        case "titles": return renderTitles(ctx)
        case "rip": return renderRip(ctx)
      }
    },
    async key(k, ctx) {
      const n = k.name
      if (view === "drive") {
        if (confirmRule) {
          confirmRule = false
          if (n === "y") {
            try {
              const path = writeAllTracksRule()
              ctx.setStatus(`MakeMKV now keeps all tracks (${path})`)
            } catch (e) { ctx.setError(`Could not write MakeMKV settings: ${errMsg(e)}`) }
          } else ctx.setStatus("Unchanged.")
          return true
        }
        if (n === "up" && driveSel > 0) { driveSel--; return true }
        if (n === "down" && driveSel < drives.length - 1) { driveSel++; return true }
        if (n === "r") { void poll(ctx); ctx.setStatus("Refreshing drives..."); return true }
        if (n === "k") { kind = currentKind(ctx) === "movie" ? "tv" : "movie"; return true }
        if (n === "a" && ruleWarning()) { confirmRule = true; return true }
        if (n === "p") { processRips(ctx); return true }
        if (n === "return") { await openDisc(ctx); return true }
        return false
      }
      if (view === "titles" && disc) {
        const t = disc.titles[sel]
        if (n === "up" && sel > 0) { sel--; return true }
        if (n === "down" && sel < disc.titles.length - 1) { sel++; return true }
        if ((n === "space" || k.sequence === " ") && t) {
          if (selected.has(t.id)) selected.delete(t.id); else selected.add(t.id)
          return true
        }
        if (n === "k") {
          kind = currentKind(ctx) === "movie" ? "tv" : "movie"
          selected = new Set(defaultSelection(disc.titles, kind, ctx.config))
          ctx.setStatus(`Disc type: ${kind === "tv" ? "TV episodes" : "Movie"} – default selection updated`)
          return true
        }
        if (n === "return") { await rip(ctx); return true }
        if (n === "escape") { toDrive(ctx); return true }
        return false
      }
      if (view === "rip") {
        if (n === "return") { toDrive(ctx); return true }
        if (n === "p") { processRips(ctx); return true }
        if (n === "escape") return false // app goes home; enter() resets to the drive view
        return false
      }
      return false
    },
  }
}
