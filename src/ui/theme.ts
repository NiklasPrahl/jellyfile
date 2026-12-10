import type { MediaFormat } from "../types"

export const VERSION = "0.1.0"

export const C = {
  bg: "#0d1117", panel: "#161b22", border: "#30363d", selBg: "#252b37",
  accent: "#AA5CC3", blue: "#00A4DC", green: "#3fb950", red: "#f85149",
  yellow: "#d29922", dim: "#8b949e", text: "#e6edf3",
}

// The user's banner: keep the manually adjusted spaces before the Y block.
export const BANNER = [
  "      ██╗███████╗██╗     ██╗    ██╗   ██╗███████╗██╗██╗     ███████╗",
  "      ██║██╔════╝██║     ██║    ╚██╗ ██╔╝██╔════╝██║██║     ██╔════╝",
  "      ██║█████╗  ██║     ██║     ╚████╔╝ █████╗  ██║██║     █████╗  ",
  "██╗   ██║██╔══╝  ██║     ██║      ╚██╔╝  ██╔══╝  ██║██║     ██╔══╝  ",
  "╚██████╔╝███████╗███████╗███████╗  ██║   ██║     ██║███████╗███████╗",
  " ╚═════╝ ╚══════╝╚══════╝╚══════╝  ╚═╝   ╚═╝     ╚═╝╚══════╝╚══════╝",
]

export const BANNER_COLORS = ["#00A4DC", "#2295D6", "#4486D1", "#6677CC", "#8868C7", "#AA5CC3"]

export const FORMATS: MediaFormat[] = ["DVD", "Blu-ray", "Blu-ray-4K"]

export const fmtColor = (f: MediaFormat) =>
  f === "Blu-ray-4K" ? C.yellow : f === "Blu-ray" ? C.accent : C.dim

export const fmtLabel = (f: MediaFormat) => `[${f.replace("-4K", " 4K")}]`

export const MODE_LABELS: Record<string, string> = { keep_both: "Both", mp4_only: "MP4", mkv_only: "MKV" }
export const CONVERSION_MODES = ["keep_both", "mp4_only", "mkv_only"] as const
