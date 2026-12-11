import { mkdirSync, copyFileSync, renameSync, existsSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import type { MovieFile, AppConfig } from "../types"
import { folderName, fileName } from "./naming"

/**
 * Moves a source file into the library, so the next run does not process it again.
 * Never overwrites: if the target already exists with the same size (e.g. copied by an
 * earlier version), only the source is removed; a different file there is an error and
 * the source stays. Across volumes it copies, checks the size, then deletes the source.
 */
export function moveInto(src: string, dest: string): void {
  if (existsSync(dest)) {
    if (statSync(dest).size === statSync(src).size) { unlinkSync(src); return }
    throw new Error(`Target already exists with different content, source kept: ${dest}`)
  }
  try {
    renameSync(src, dest)
  } catch (e: any) {
    if (e?.code !== "EXDEV") throw e
    copyFileSync(src, dest)
    if (statSync(dest).size !== statSync(src).size) {
      try { unlinkSync(dest) } catch {}
      throw new Error(`Copy incomplete, source kept: ${dest}`)
    }
    unlinkSync(src)
  }
}

export function organizeMovie(m: MovieFile, outputDir: string, config: AppConfig, mp4Path?: string): void {
  const dir = join(outputDir, folderName(m, config))
  mkdirSync(dir, { recursive: true })

  // MKV handling
  if (m.originalPath.toLowerCase().endsWith(".mkv")) {
    if (m.conversionMode !== "mp4_only") {
      moveInto(m.originalPath, join(dir, fileName(m, "mkv", config)))
    }
  } else if (m.originalPath.toLowerCase().endsWith(".mp4")) {
    // An MP4 source is moved to the right place (unless it was converted again, which shouldn't happen)
    if (!mp4Path) moveInto(m.originalPath, join(dir, fileName(m, "mp4", config)))
  }

  // New MP4 handling (from conversion)
  if (mp4Path && existsSync(mp4Path)) {
    const dest = join(dir, fileName(m, "mp4", config))
    if (!existsSync(dest)) renameSync(mp4Path, dest)
  }
}
