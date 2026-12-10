import { Box, Text, t, bold, fg } from "@opentui/core"
import { C } from "./theme"

/**
 * Small building blocks for the panel content. Every row has a fixed height of 1 and
 * every text is clipped to its cell, so the fixed-height panel never wraps or overlaps.
 */

export type Node = any

/** Clips a string to n cells, with an ellipsis if it was cut. */
export function clip(s: string, n: number): string {
  const str = String(s ?? "")
  if (n <= 0) return ""
  if (str.length <= n) return str
  if (n === 1) return "…"
  return str.slice(0, n - 1) + "…"
}

export function txt(s: string, color: string = C.text, isBold = false): Node {
  const styled = isBold ? bold(fg(color)(s)) : fg(color)(s)
  return Text({ content: t`${styled}` })
}

/** A fixed-width, single-line cell. */
export function cell(width: number, s: string, color: string = C.text, isBold = false): Node {
  return Box({ width, height: 1, flexShrink: 0 }, txt(clip(s, Math.max(1, width - 1)), color, isBold))
}

/** A cell that takes the remaining width (text clipped to maxLen). */
export function growCell(s: string, maxLen: number, color: string = C.text, isBold = false): Node {
  return Box({ flexGrow: 1, height: 1 }, txt(clip(s, maxLen), color, isBold))
}

export function row(children: Node[], opts: { selected?: boolean; paddingLeft?: number } = {}): Node {
  return Box(
    {
      flexDirection: "row", width: "100%", height: 1, flexShrink: 0,
      paddingLeft: opts.paddingLeft ?? 1, paddingRight: 1,
      backgroundColor: opts.selected ? C.selBg : undefined,
    },
    ...children,
  )
}

export function spacer(height = 1): Node {
  return Box({ width: "100%", height, flexShrink: 0 })
}

/** Left: bold title, right: dim key hints. */
export function heading(left: string, right = "", width = 80): Node {
  const rightClipped = clip(right, Math.max(0, width - left.length - 2))
  return Box(
    { flexDirection: "row", justifyContent: "space-between", width: "100%", height: 1, flexShrink: 0 },
    txt(left, C.text, true),
    txt(rightClipped, C.dim),
  )
}

export function centered(s: string, color: string = C.text, isBold = false, width = 80): Node {
  return Box({ width: "100%", height: 1, alignItems: "center", flexShrink: 0 }, txt(clip(s, width), color, isBold))
}

export interface Col { w: number | "grow"; label: string }

/** Table header + horizontal rule (2 rows). */
export function tableHeader(cols: Col[], width: number): Node[] {
  return [
    row(cols.map((c) => (c.w === "grow" ? growCell(c.label, 30, C.dim, true) : cell(c.w, c.label, C.dim, true)))),
    Box({ width: "100%", height: 1, paddingLeft: 1, flexShrink: 0 }, txt("─".repeat(Math.max(10, width)), C.border)),
  ]
}

/** First index of a scrolling window that keeps `sel` visible (centered where possible). */
export function windowStart(sel: number, total: number, visible: number): number {
  if (total <= visible) return 0
  return Math.max(0, Math.min(sel - Math.floor(visible / 2), total - visible))
}

export function progressBar(pct: number, width = 40): string {
  const p = Math.max(0, Math.min(100, pct || 0))
  const filled = Math.round((p / 100) * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

/** Label/value line used on the start screens and in the settings. */
export function fieldRow(
  label: string,
  value: string,
  opts: { selected: boolean; editing?: string | null; labelWidth: number; valueWidth: number; secret?: boolean },
): Node {
  const prefix = opts.selected ? "> " : "  "
  const editing = opts.editing !== undefined && opts.editing !== null
  let shown: string
  let color: string = C.dim
  if (editing) {
    // show the end of long values while typing
    const v = (opts.editing as string) + "_"
    shown = v.length > opts.valueWidth ? "…" + v.slice(v.length - opts.valueWidth + 1) : v
    color = C.green
  } else if (opts.secret && value) {
    shown = "*".repeat(Math.min(value.length, 16))
  } else {
    shown = clip(value || "(not set)", opts.valueWidth)
  }
  return Box(
    {
      flexDirection: "row", width: "100%", height: 1, flexShrink: 0, paddingLeft: 1,
      backgroundColor: opts.selected || editing ? C.selBg : undefined,
    },
    Box({ width: opts.labelWidth, height: 1, flexShrink: 0 },
      txt(clip(prefix + label + ":", opts.labelWidth - 1), opts.selected || editing ? C.accent : C.text)),
    Box({ flexGrow: 1, height: 1 }, txt(shown, color)),
  )
}

/** Big button (3 rows, double border). */
export function button(label: string, selected: boolean): Node {
  return Box(
    {
      width: "100%", height: 3, flexShrink: 0, justifyContent: "center", alignItems: "center",
      borderStyle: "double", borderColor: selected ? C.accent : C.border,
      backgroundColor: selected ? C.selBg : C.panel,
    },
    txt(selected ? `>>> ${label} <<<` : label, selected ? C.accent : C.dim, selected),
  )
}

export function statusIcon(status: string): { icon: string; color: string } {
  switch (status) {
    case "converting":
    case "subtitles":
    case "organizing":
    case "artwork":
      return { icon: "◉", color: C.yellow }
    case "done": return { icon: "✓", color: C.green }
    case "error": return { icon: "✗", color: C.red }
    case "skipped": return { icon: "–", color: C.dim }
    case "ready": return { icon: "●", color: C.accent }
    default: return { icon: "○", color: C.dim }
  }
}

export function fmtDuration(sec: number): string {
  if (!sec || sec <= 0) return "--:--"
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`
}

export function humanSize(bytes: number): string {
  const GB = 1024 ** 3
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
}
