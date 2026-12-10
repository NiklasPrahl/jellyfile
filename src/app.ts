import { Box, type CliRenderer } from "@opentui/core"
import type { AppConfig, ModeId } from "./types"
import { saveConfig as persistConfig, choicesFor } from "./config"
import { SETTINGS_GROUPS, ALL_SETTINGS, firstIndexOfGroup } from "./settings"
import type { Ctx, Key, Mode } from "./modes/mode"
import { C, BANNER, BANNER_COLORS, VERSION } from "./ui/theme"
import { txt, clip, heading, row, cell, growCell, fieldRow, spacer, centered, type Node } from "./ui/kit"
import { logError, errMsg } from "./services/log"
import { TMDB_ATTRIBUTION } from "./services/tmdb"

/**
 * App shell: frame (banner, step navigation, panel, status, footer), mode menu, settings,
 * shared text editor and key routing. The pipelines live in the modes (src/modes/*).
 */

interface MenuItem { id: ModeId; label: string; desc: string }
interface MenuGroup { label: string; items: MenuItem[] }

export const MENU: MenuGroup[] = [
  {
    label: "Movies",
    items: [
      { id: "movies", label: "Movie folder", desc: "Name, convert, subtitles, artwork & NFO for ripped movies" },
      { id: "disc", label: "Disc ripping", desc: "Insert discs one by one, pick titles, rip with MakeMKV" },
    ],
  },
  {
    label: "TV Shows",
    items: [
      { id: "tv", label: "TV episodes", desc: "Identify episodes via MediaInfo + AI web search" },
    ],
  },
  {
    label: "Music",
    items: [
      { id: "music", label: "Music (experimental)", desc: "Preview and copy tagged files into Artist/Album folders" },
    ],
  },
]

const MENU_ITEMS: MenuItem[] = MENU.flatMap((g) => g.items)

type View = "home" | "mode" | "settings"

export interface AppOptions {
  config: AppConfig
  modes: Record<ModeId, Mode>
  /** write config changes to disk (false in tests) */
  persist?: boolean
  onQuit?: () => void
}

export function createApp(renderer: CliRenderer, opts: AppOptions) {
  const config = opts.config
  const modes = opts.modes
  let view: View = "home"
  let settingsReturn: View = "home"
  let active: Mode | null = null
  let homeSel = 0
  let settingsSel = 0
  let settingsScroll = 0
  let status = ""
  let error = ""
  let busy = false
  let busyLabel = ""
  let quitArmed = false
  let edit: { id: string; value: string; commit: (v: string) => void | Promise<void> } | null = null

  // ── Layout ──────────────────────────────────────────────────────────────
  const termW = () => renderer.width || 80
  const termH = () => renderer.height || 40
  const compact = () => termH() < 30
  function panelHeight(): number {
    const top = compact() ? 1 : 2
    const header = compact() ? 2 : 9 // banner 6 + gap + subtitle + gap
    const nav = 2
    const footer = 2
    return Math.max(12, termH() - top - header - nav - footer)
  }

  const ctx: Ctx = {
    config,
    saveConfig: () => { if (opts.persist !== false) persistConfig(config) },
    render: () => render(),
    setStatus: (s) => { status = s; error = "" },
    setError: (s) => { error = s },
    get width() { return Math.max(40, termW() - 16) },
    get rows() { return panelHeight() - 5 },
    get busy() { return busy },
    startEdit(id, initial, commit) {
      edit = { id, value: initial ?? "", commit }
      render()
    },
    editValue(id) {
      return edit && edit.id === id ? edit.value : null
    },
    async runBusy(label, fn) {
      if (busy) return
      busy = true
      busyLabel = label
      error = ""
      render()
      try {
        await fn()
      } catch (e) {
        error = errMsg(e)
        logError(e, `${active?.id ?? "app"}: ${label}`)
      } finally {
        busy = false
        busyLabel = ""
        quitArmed = false
        render()
      }
    },
    goHome() {
      active?.leave?.()
      active = null
      view = "home"
      status = ""
      error = ""
      render()
    },
    openMode(id, modeOpts) {
      active?.leave?.()
      active = modes[id]
      view = "mode"
      status = ""
      error = ""
      active.enter(ctx, modeOpts)
      render()
    },
  }

  // ── Render ──────────────────────────────────────────────────────────────
  function subtitle(): string {
    if (view === "mode" && active) return active.subtitle
    if (view === "settings") return "Settings"
    return "Your Jellyfin ingest toolbox"
  }

  function renderHeader(children: Node[]) {
    if (compact()) {
      children.push(spacer(1))
      children.push(Box({ width: "100%", height: 1, flexDirection: "row", justifyContent: "center", flexShrink: 0 },
        txt("JELLYFILE", C.accent, true), txt("  ·  " + subtitle(), C.dim, true)))
      children.push(spacer(1))
      return
    }
    children.push(spacer(2))
    children.push(Box({ width: "100%", flexDirection: "column", alignItems: "center", flexShrink: 0 },
      ...BANNER.map((line, i) => txt(line, BANNER_COLORS[i]))))
    children.push(spacer(1))
    children.push(centered(subtitle(), C.dim, true, termW()))
    children.push(spacer(1))
  }

  function renderNav(children: Node[]) {
    const steps = view === "mode" && active ? active.steps : []
    if (!steps.length) {
      children.push(spacer(2))
      return
    }
    const current = active!.currentStep()
    const done = active!.doneSteps()
    children.push(Box(
      { width: "100%", height: 1, flexDirection: "row", gap: 3, justifyContent: "center", marginBottom: 1, flexShrink: 0 },
      ...steps.map((s, i) => {
        const isActive = s.id === current
        const isDone = done.includes(s.id)
        const color = isActive ? C.accent : isDone ? C.green : C.dim
        const label = `${s.icon} ${i + 1}. ${s.label}`
        return txt(isActive ? `[ ${label} ]` : label, color, isActive)
      }),
    ))
  }

  function statusLine(): Node {
    const max = Math.max(20, termW() - 20)
    let node: Node = null
    if (quitArmed) node = txt(clip("! Task running – press Q again to abort and quit", max), C.yellow, true)
    else if (error) node = txt(clip("✗ " + error, max), C.red)
    else if (busy) node = txt(clip("◌ " + (status || busyLabel || "Working..."), max), C.yellow)
    else if (status) node = txt(clip("● " + status, max), C.green)
    return Box({ width: "100%", height: 1, flexDirection: "row", justifyContent: "flex-end", paddingRight: 2, flexShrink: 0 },
      ...(node ? [node] : []))
  }

  function footer(): Node {
    let hint: string
    if (edit) hint = "Type to edit · Enter Save · Esc Cancel"
    else if (view === "home") hint = "↑↓ Select · Enter Open · 1-4 Quick · S Settings · Q Quit"
    else if (view === "settings") hint = "↑↓ Select · Enter Edit/Toggle · Esc/S Back · Q Quit"
    else if (busy) hint = "Working… · Q Quit (asks first)"
    else hint = "Q Quit · S Settings · Esc Back"
    return Box({ width: "100%", height: 1, flexDirection: "row", justifyContent: "space-between", paddingLeft: 6, paddingRight: 6, marginTop: 1, flexShrink: 0 },
      txt(clip(hint, termW() - 22), C.dim),
      txt(`v${VERSION}`, C.dim))
  }

  function render() {
    try {
      for (const child of renderer.root.getChildren().slice()) {
        renderer.root.remove(child.id)
        child.destroyRecursively()
      }
      const children: Node[] = []
      renderHeader(children)
      renderNav(children)

      let content: Node[] = []
      try {
        content = view === "home" ? renderHome() : view === "settings" ? renderSettings() : active ? active.render(ctx) : []
      } catch (e) {
        logError(e, "render")
        content = [txt("Render error: " + errMsg(e), C.red)]
      }

      children.push(Box({ width: "100%", paddingLeft: 4, paddingRight: 4, flexDirection: "column", alignItems: "center", flexShrink: 0 },
        Box({ width: "100%", height: panelHeight(), borderStyle: "rounded", borderColor: C.border, flexDirection: "column", padding: 0 },
          Box({ width: "100%", height: "100%", flexDirection: "column", backgroundColor: C.panel, paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1, flexGrow: 1 },
            ...content.filter(Boolean),
            Box({ flexGrow: 1 }),
            statusLine(),
          ))))
      children.push(footer())

      renderer.root.add(Box({ width: "100%", height: "100%", flexDirection: "column", backgroundColor: C.bg }, ...children))
      renderer.requestRender()
    } catch (e) {
      logError(e, "Critical Render Error")
    }
  }

  // ── Home (mode menu) ────────────────────────────────────────────────────
  function renderHome(): Node[] {
    const out: Node[] = [heading("Choose a mode", "", ctx.width), spacer(1)]
    let idx = 0
    for (const g of MENU) {
      out.push(Box({ width: "100%", backgroundColor: C.border, paddingLeft: 1, height: 1, flexShrink: 0 },
        txt(" " + g.label.toUpperCase(), C.accent, true)))
      for (const item of g.items) {
        const sel = idx === homeSel
        const n = idx + 1
        out.push(row([
          cell(4, sel ? `▸${n}` : ` ${n}`, sel ? C.accent : C.dim, sel),
          cell(24, item.label, sel ? C.accent : C.text, sel),
          growCell(item.desc, Math.max(10, ctx.width - 32), C.dim),
        ], { selected: sel }))
        idx++
      }
      out.push(spacer(1))
    }
    if (config.tmdbApiKey) out.push(centered(TMDB_ATTRIBUTION, C.dim, false, ctx.width))
    return out
  }

  // ── Settings ────────────────────────────────────────────────────────────
  function openSettings() {
    settingsReturn = view === "settings" ? settingsReturn : view
    view = "settings"
    settingsSel = active ? firstIndexOfGroup(active.settingsGroup) : 0
    settingsScroll = 0
    status = ""
    error = ""
    render()
  }

  function closeSettings() {
    view = settingsReturn === "mode" && active ? "mode" : "home"
    status = ""
    error = ""
    render()
  }

  const labelWidth = Math.max(...ALL_SETTINGS.map((s) => s.label.length)) + 4

  function renderSettings(): Node[] {
    const current = ALL_SETTINGS[settingsSel]
    const out: Node[] = [
      heading("Settings", "↑↓ Scroll · Enter Edit", ctx.width),
      Box({ width: "100%", height: 1, flexShrink: 0 }, txt(clip(current?.hint || "", ctx.width), C.dim)),
    ]
    const viewport = Math.max(4, ctx.rows - 2)
    const rows: Node[] = []
    const rowItem: (number | null)[] = []
    let abs = 0
    for (const group of SETTINGS_GROUPS) {
      rows.push(Box({ width: "100%", backgroundColor: C.border, paddingLeft: 1, height: 1, flexShrink: 0 },
        txt(" " + group.label.toUpperCase(), C.accent, true)))
      rowItem.push(null)
      for (const s of group.items) {
        const sel = abs === settingsSel
        rows.push(fieldRow(s.label, String((config as any)[s.key] ?? ""), {
          selected: sel,
          editing: ctx.editValue(`setting:${String(s.key)}`),
          labelWidth,
          valueWidth: Math.max(10, ctx.width - labelWidth - 2),
          secret: s.kind === "secret",
        }))
        rowItem.push(abs)
        abs++
      }
      rows.push(spacer(1))
      rowItem.push(null)
    }
    const selRow = rowItem.indexOf(settingsSel)
    // keep the group header visible when jumping to the first item of a group
    const headerRow = selRow > 0 && rowItem[selRow - 1] === null ? selRow - 1 : selRow
    if (headerRow < settingsScroll) settingsScroll = headerRow
    if (selRow >= settingsScroll + viewport) settingsScroll = selRow - viewport + 1
    settingsScroll = Math.max(0, Math.min(settingsScroll, rows.length - viewport))
    out.push(...rows.slice(settingsScroll, settingsScroll + viewport))
    return out
  }

  function settingsKey(k: Key) {
    if (k.name === "escape" || k.name === "s") { closeSettings(); return }
    if (k.name === "up" && settingsSel > 0) { settingsSel--; render(); return }
    if (k.name === "down" && settingsSel < ALL_SETTINGS.length - 1) { settingsSel++; render(); return }
    if (k.name !== "return") return
    const item = ALL_SETTINGS[settingsSel]
    const key = item.key
    if (item.kind === "toggle" || item.kind === "choice") {
      const choices = choicesFor(key) ?? ["on", "off"]
      const cur = String((config as any)[key])
      const next = choices[(choices.indexOf(cur) + 1) % choices.length]
      ;(config as any)[key] = next
      ctx.saveConfig()
      status = `${item.label}: ${next}`
      error = ""
      render()
      return
    }
    ctx.startEdit(`setting:${String(key)}`, String((config as any)[key] ?? ""), (v) => {
      const value = v.trim()
      if (item.kind === "number" && !/^\d+$/.test(value)) throw new Error(`${item.label} must be a whole number`)
      ;(config as any)[key] = value
      ctx.saveConfig()
      status = "Updated!"
    })
  }

  // ── Keys ────────────────────────────────────────────────────────────────
  function normalize(ev: any): Key {
    return {
      name: String(ev?.name || ev?.sequence || "").toLowerCase(),
      sequence: String(ev?.sequence ?? ""),
      ctrl: !!ev?.ctrl,
      shift: !!ev?.shift,
    }
  }

  /** Stops timers and child processes of all modes (also used on process exit). */
  function abortAll() {
    try { active?.leave?.() } catch {}
    for (const m of Object.values(modes)) { try { m.abort?.() } catch {} }
  }

  function quit() {
    abortAll()
    opts.onQuit?.()
  }

  async function handleEditKey(k: Key) {
    if (!edit) return
    if (k.name === "escape") { edit = null; render(); return }
    if (k.name === "return") {
      const { value, commit } = edit
      edit = null
      try {
        await commit(value)
      } catch (e) {
        error = errMsg(e)
      }
      render()
      return
    }
    if (k.name === "backspace") { edit.value = edit.value.slice(0, -1); render(); return }
    if (!k.ctrl && k.sequence.length === 1 && k.sequence >= " ") {
      edit.value += k.sequence
      render()
    }
  }

  async function handleKey(ev: any) {
    const k = normalize(ev)
    try {
      // 1. text input swallows everything (a "q" in a title must not quit)
      if (edit) { await handleEditKey(k); return }

      // 2. quit: immediate when idle, confirmation while a task runs
      if (k.name === "q") {
        if (!busy || quitArmed) { quit(); return }
        quitArmed = true
        render()
        return
      }
      if (quitArmed) { quitArmed = false; render() }

      // 3. while busy only the mode's busy keys
      if (busy) {
        if (view === "mode" && active?.busyKey?.(k, ctx)) render()
        return
      }

      error = ""
      if (k.name === "s" && view !== "settings") { openSettings(); return }
      if (view === "settings") { settingsKey(k); return }

      if (view === "home") {
        if (k.name === "up" && homeSel > 0) { homeSel--; render(); return }
        if (k.name === "down" && homeSel < MENU_ITEMS.length - 1) { homeSel++; render(); return }
        const num = parseInt(k.name, 10)
        if (num >= 1 && num <= MENU_ITEMS.length) { homeSel = num - 1; ctx.openMode(MENU_ITEMS[homeSel].id); return }
        if (k.name === "return") { ctx.openMode(MENU_ITEMS[homeSel].id); return }
        render()
        return
      }

      if (view === "mode" && active) {
        const handled = await active.key(k, ctx)
        if (!handled && k.name === "escape" && !busy) { ctx.goHome(); return }
        render()
      }
    } catch (e) {
      error = errMsg(e)
      logError(e, "key handler")
      render()
    }
  }

  function handlePaste(text: string) {
    if (!edit) return
    edit.value += text.replace(/[\r\n]+/g, "")
    render()
  }

  return {
    ctx,
    render,
    handleKey,
    handlePaste,
    abortAll,
    get view() { return view },
    get active() { return active },
    get status() { return status },
    get error() { return error },
    get busy() { return busy },
  }
}

export type App = ReturnType<typeof createApp>
