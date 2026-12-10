/** Formatting helpers shared by services and UI (no UI dependencies). */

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
