import { existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import type { ChildProcess } from "node:child_process"
import type { AppConfig, DiscInfo, DiscKind, DiscStream, DiscTitle, DriveInfo } from "../types"
import { runCmd } from "./proc"
import { toIso1, uniqueLangs } from "./lang"
import { humanSize } from "./format"
import { parseMkvmergeJson } from "./mediainfo"

/**
 * MakeMKV command line (makemkvcon) in robot mode (-r).
 *
 * Robot lines used here:
 *   DRV:index,state,unused,flags,"drive name","disc name","device"   (state 2 = disc inserted, 256 = no drive)
 *   CINFO:attr,code,"value"            disc attributes
 *   TINFO:title,attr,code,"value"      title attributes
 *   SINFO:title,stream,attr,code,"value"  stream attributes
 *   PRGV:current,total,max             progress
 *   PRGC/PRGT:code,id,"name"           current/total operation
 *   MSG:code,flags,count,"message",... messages
 * Attribute ids (apdefs.h): 1 type, 2 name, 3 lang code, 4 lang name, 6 codec short, 7 codec long,
 * 8 chapters, 9 duration, 10 size, 11 size bytes, 16 source file, 19 video size, 26 segment map,
 * 27 output file name, 32 volume name, 40 audio channel layout.
 *
 * NOTE: title ids depend on --minlength, so info and mkv must use the same value.
 */

const A = { TYPE: 1, NAME: 2, LANG: 3, LANG_NAME: 4, CODEC_SHORT: 6, CODEC_LONG: 7, CHAPTERS: 8, DURATION: 9, SIZE: 10, SIZE_BYTES: 11, SOURCE: 16, STREAM_FLAGS: 22, SEGMENTS: 26, OUTPUT: 27, TREE_INFO: 30, VOLUME: 32, LAYOUT: 40 }
/** Stream flag bits MakeMKV sets on the "forced only" variant it derives from a PGS track. */
const FORCED_ONLY_FLAGS = 0x1800

/** Splits a robot line "TYPE:a,b,"c, d"" into its type and fields. */
export function parseRobotLine(line: string): { type: string; fields: string[] } | null {
  const m = line.match(/^([A-Z]+):(.*)$/)
  if (!m) return null
  const fields: string[] = []
  const s = m[2]
  let cur = ""
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (c === "\\" && s[i + 1] === '"') { cur += '"'; i++ }
      else if (c === '"') inStr = false
      else cur += c
    } else if (c === '"') inStr = true
    else if (c === ",") { fields.push(cur); cur = "" }
    else cur += c
  }
  fields.push(cur)
  return { type: m[1], fields }
}

export function parseDrives(output: string): DriveInfo[] {
  const drives: DriveInfo[] = []
  for (const line of output.split(/\r?\n/)) {
    const p = parseRobotLine(line)
    if (!p || p.type !== "DRV") continue
    const [index, state, , , driveName = "", discName = "", device = ""] = p.fields
    const st = parseInt(state, 10)
    if (st === 256 || !driveName) continue
    drives.push({ index: parseInt(index, 10), state: st, driveName: driveName.trim(), discName: discName.trim(), device: device.trim(), hasDisc: st === 2 || (!!discName && st !== 0 && st !== 1) })
  }
  return drives
}

export function parseDuration(s: string): number {
  const parts = (s || "").split(":").map((x) => parseInt(x, 10))
  if (parts.some((n) => isNaN(n))) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

export function parseDiscInfo(output: string): DiscInfo {
  const disc: DiscInfo = { type: "", name: "", volumeName: "", titles: [] }
  const titles = new Map<number, DiscTitle>()
  const streams = new Map<string, DiscStream & { _type?: string }>()
  const title = (id: number) => {
    let t = titles.get(id)
    if (!t) {
      t = { id, name: "", durationSec: 0, chapters: 0, sizeBytes: 0, sizeHuman: "", sourceFile: "", segmentMap: "", outputFile: "", streams: [] }
      titles.set(id, t)
    }
    return t
  }
  for (const line of output.split(/\r?\n/)) {
    const p = parseRobotLine(line)
    if (!p) continue
    if (p.type === "CINFO") {
      const [attr, , value = ""] = p.fields
      const a = parseInt(attr, 10)
      if (a === A.TYPE) disc.type = value
      else if (a === A.NAME) disc.name = value
      else if (a === A.VOLUME) disc.volumeName = value
    } else if (p.type === "TINFO") {
      const [tid, attr, , value = ""] = p.fields
      const t = title(parseInt(tid, 10))
      switch (parseInt(attr, 10)) {
        case A.NAME: t.name = value; break
        case A.CHAPTERS: t.chapters = parseInt(value, 10) || 0; break
        case A.DURATION: t.durationSec = parseDuration(value); break
        case A.SIZE: t.sizeHuman = value; break
        case A.SIZE_BYTES: t.sizeBytes = parseInt(value, 10) || 0; break
        case A.SOURCE: t.sourceFile = value; break
        case A.SEGMENTS: t.segmentMap = value; break
        case A.OUTPUT: t.outputFile = value; break
      }
    } else if (p.type === "SINFO") {
      const [tid, sid, attr, code, value = ""] = p.fields
      const key = `${tid}/${sid}`
      let s = streams.get(key)
      if (!s) {
        s = { type: "video", lang: "", langName: "", codec: "" }
        streams.set(key, s)
        title(parseInt(tid, 10))
      }
      switch (parseInt(attr, 10)) {
        case A.TYPE: {
          const c = parseInt(code, 10)
          s._type = c === 6202 || /audio/i.test(value) ? "audio" : c === 6203 || /subtitle/i.test(value) ? "subtitle" : "video"
          break
        }
        case A.LANG: s.lang = toIso1(value); break
        case A.LANG_NAME: s.langName = value; break
        case A.CODEC_SHORT: s.codec = value; break
        case A.CODEC_LONG: if (!s.codec) s.codec = value; if (/forced/i.test(value)) s.forced = true; break
        case A.LAYOUT: s.channels = value; break
        case A.STREAM_FLAGS: if ((parseInt(value, 10) || 0) & FORCED_ONLY_FLAGS) s.forcedOnly = true; break
        case A.TREE_INFO: if (/\(forced only\)/i.test(value)) s.forcedOnly = true; break
      }
    }
  }
  for (const [key, s] of streams) {
    const tid = parseInt(key.split("/")[0], 10)
    const { _type, ...rest } = s
    title(tid).streams.push({ ...rest, type: (_type as DiscStream["type"]) || "video" })
  }
  for (const t of titles.values()) if (!t.sizeHuman && t.sizeBytes) t.sizeHuman = humanSize(t.sizeBytes)
  disc.titles = [...titles.values()].sort((a, b) => a.id - b.id)
  return disc
}

export function parseProgress(line: string): number | null {
  const p = parseRobotLine(line)
  if (!p || p.type !== "PRGV") return null
  const total = parseInt(p.fields[1], 10)
  const max = parseInt(p.fields[2], 10)
  if (!max || isNaN(total)) return null
  return Math.max(0, Math.min(100, (total / max) * 100))
}

/** Text of a MSG line (for status and error reporting). */
export function messageText(line: string): { code: number; text: string } | null {
  const p = parseRobotLine(line)
  if (!p || p.type !== "MSG") return null
  return { code: parseInt(p.fields[0], 10), text: p.fields[3] || "" }
}

export const titleAudioLangs = (t: DiscTitle) => uniqueLangs(t.streams.filter((s) => s.type === "audio").map((s) => s.lang))
export const titleSubLangs = (t: DiscTitle) => uniqueLangs(t.streams.filter((s) => s.type === "subtitle" && !s.forcedOnly).map((s) => s.lang))

// ── Default title selection ─────────────────────────────────────────────────

/**
 * Movie: the longest title with audio in the preferred language (if any title has it).
 * TV: all titles of episode length; duplicates (same duration and chapters) only once.
 */
export function defaultSelection(titles: DiscTitle[], kind: DiscKind, config: AppConfig): number[] {
  if (!titles.length) return []
  const lang = toIso1(config.metadataLanguage) || "de"
  const withLang = titles.filter((t) => titleAudioLangs(t).includes(lang))
  const pool = withLang.length ? withLang : titles
  if (kind === "movie") {
    const best = [...pool].sort((a, b) => b.durationSec - a.durationSec || b.chapters - a.chapters || b.sizeBytes - a.sizeBytes || a.id - b.id)[0]
    return [best.id]
  }
  const min = (parseInt(config.discEpisodeMinMin, 10) || 15) * 60
  const max = (parseInt(config.discEpisodeMaxMin, 10) || 75) * 60
  const picked: DiscTitle[] = []
  for (const t of pool.filter((t) => t.durationSec >= min && t.durationSec <= max)) {
    const dup = picked.some((p) => Math.abs(p.durationSec - t.durationSec) <= 2 && p.chapters === t.chapters && (p.segmentMap === t.segmentMap || p.sizeBytes === t.sizeBytes))
    if (!dup) picked.push(t)
  }
  return picked.map((t) => t.id)
}

/** A safe folder/file name from the disc name ("Better Call Saul: Season 2" -> "Better Call Saul - Season 2"). */
export function discLabel(disc: DiscInfo, drive?: DriveInfo): string {
  const raw = disc.name || disc.volumeName || drive?.discName || "Disc"
  return raw.normalize("NFC").replace(/\s*:\s*/g, " - ").replace(/[<>"/\\|?*]/g, "").replace(/\s{2,}/g, " ").trim() || "Disc"
}

export function ripTargetDir(kind: DiscKind, label: string, config: AppConfig): string {
  return kind === "tv" ? join(config.tvSourceDir, label) : config.sourceDir
}

// ── Running makemkvcon ──────────────────────────────────────────────────────

let activeRip: ChildProcess | null = null

const MAC_APP_BIN = "/Applications/MakeMKV.app/Contents/MacOS/makemkvcon"

/** The configured makemkvcon; on macOS the app bundle is used when the plain name is not in PATH. */
export function makemkvBin(config: AppConfig): string {
  const p = config.makemkvconPath || "makemkvcon"
  if (p === "makemkvcon" && process.platform === "darwin" && !Bun.which(p) && existsSync(MAC_APP_BIN)) return MAC_APP_BIN
  return p
}

export function killActiveMakemkv(): void {
  if (activeRip) {
    try { activeRip.kill("SIGKILL") } catch {}
    activeRip = null
  }
}

function cliError(r: { error?: string; stdout: string; stderr: string; code: number | null }, what: string): string | null {
  if (r.error) return /ENOENT|not found/i.test(r.error) ? "makemkvcon not found – check Settings › Tool Paths" : `${what}: ${r.error}`
  const out = (r.stdout + r.stderr).trim()
  if (/Failed to initialize/i.test(out)) return "makemkvcon: Failed to initialize (MakeMKV needs access to ~/Library/MakeMKV)"
  if (r.code !== 0 && !/^(DRV|TINFO|CINFO|MSG):/m.test(out)) return `${what} failed (exit ${r.code}): ${out.split("\n").pop()?.slice(0, 120)}`
  return null
}

/** Optical disc from `diskutil info -plist` (as JSON); null if the disk is not an optical drive. */
export function parseDiskutilInfo(info: any): DriveInfo | null {
  if (!info || !info.OpticalDeviceType) return null
  const node = String(info.DeviceNode || "")
  return {
    index: -1,
    state: info.OpticalMediaType ? 2 : 0,
    driveName: String(info.MediaName || "Optical drive"),
    discName: String(info.VolumeName || ""),
    device: node.replace("/dev/disk", "/dev/rdisk"),
    hasDisc: !!info.OpticalMediaType,
  }
}

async function plistJson(args: string[]): Promise<any> {
  const r = await runCmd("diskutil", [args[0], "-plist", ...args.slice(1)], { timeoutMs: 20_000 })
  if (r.error || r.code !== 0) return null
  const j = await runCmd("plutil", ["-convert", "json", "-o", "-", "-"], { timeoutMs: 10_000, input: r.stdout })
  try { return JSON.parse(j.stdout) } catch { return null }
}

/**
 * macOS: asks diskutil (instant) instead of makemkvcon. MakeMKV opens a disc on every call,
 * which takes minutes for a new Blu-ray, so it must not be used for polling.
 * The MakeMKV drive index is assumed to follow the disk order and is verified in readDisc().
 */
async function listDrivesMac(): Promise<{ drives: DriveInfo[]; error?: string }> {
  const list = await plistJson(["list", "external", "physical"])
  if (!list) return { drives: [], error: "diskutil failed" }
  const drives: DriveInfo[] = []
  for (const id of (list.WholeDisks || []) as string[]) {
    const d = parseDiskutilInfo(await plistJson(["info", id]))
    if (d) drives.push(d)
  }
  drives.forEach((d, i) => { d.index = i })
  return { drives }
}

export async function listDrives(config: AppConfig): Promise<{ drives: DriveInfo[]; error?: string }> {
  if (process.platform === "darwin" && !process.env.JELLYFILE_FORCE_MAKEMKV_DRIVES) return listDrivesMac()
  const r = await runCmd(makemkvBin(config), ["-r", "--cache=1", "info", "disc:9999"], { timeoutMs: 10 * 60_000 })
  const err = cliError(r, "Drive scan")
  if (err) return { drives: [], error: err }
  return { drives: parseDrives(r.stdout) }
}

/** Turns MakeMKV's messages into a clear reason why a disc could not be opened. */
export function explainOpenFailure(output: string): string | null {
  const msgs = output.split(/\r?\n/).map(messageText).filter(Boolean) as { code: number; text: string }[]
  if (msgs.some((m) => m.code === 5055 || m.code === 5052 || /evaluation period has expired/i.test(m.text))) {
    return "MakeMKV: evaluation period expired – Blu-rays need a key. Enter the current beta key (forum.makemkv.com) or your licence in MakeMKV › Help › Register, then try again."
  }
  const last = msgs.filter((m) => m.code !== 1005 && m.code !== 5075 && m.code !== 1009).pop()
  return last ? `MakeMKV: ${last.text}` : null
}

const sameDevice = (a: string, b: string) => !!a && !!b && a.replace("/dev/rdisk", "/dev/disk") === b.replace("/dev/rdisk", "/dev/disk")

export async function readDisc(config: AppConfig, drive: DriveInfo | number, onMessage?: (text: string) => void): Promise<DiscInfo> {
  const d: DriveInfo = typeof drive === "number" ? { index: drive, state: 2, driveName: "", discName: "", device: "", hasDisc: true } : drive
  const run = async (index: number) => {
    const args = ["-r", `--minlength=${parseInt(config.discMinLengthSec, 10) || 0}`, "info", `disc:${index}`]
    const r = await runCmd(makemkvBin(config), args, {
      timeoutMs: 30 * 60_000,
      onLine: (l) => {
        const m = messageText(l)
        // skip MakeMKV's debug codes and the dozens of "too short, skipped" notes
        if (m?.text && !/^DEBUG|less than minimum title length/i.test(m.text)) onMessage?.(m.text)
      },
      onSpawn: (cp) => { activeRip = cp },
    })
    activeRip = null
    const err = cliError(r, "Reading disc")
    if (err) throw new Error(err)
    return r.stdout
  }
  let out = await run(d.index)
  // diskutil order and MakeMKV's drive numbering can differ: correct it by device path once
  if (d.device) {
    const drv = parseDrives(out)
    const mine = drv.find((x) => x.index === d.index)
    const right = drv.find((x) => sameDevice(x.device, d.device))
    if (right && (!mine || !sameDevice(mine.device, d.device))) {
      d.index = right.index
      out = await run(d.index)
    }
  }
  const info = parseDiscInfo(out)
  if (!info.titles.length) {
    throw new Error(explainOpenFailure(out) || `No titles found (min length ${config.discMinLengthSec}s)`)
  }
  return info
}

export interface RipResult {
  ok: boolean
  file?: string
  error?: string
}

/**
 * Rips one title into a private temp folder inside outDir, then moves the MKV next to it
 * (never overwriting: "Name_t00 (2).mkv"). Generic MakeMKV names ("title_t00.mkv") get the
 * disc label instead, so the movie/TV AI has something to work with.
 */
export async function ripTitle(
  config: AppConfig, driveIndex: number, title: DiscTitle, outDir: string, label: string,
  onProgress: (pct: number, op: string) => void,
): Promise<RipResult> {
  const work = join(outDir, `.jellyfile-rip-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  const args = ["-r", "--progress=-same", `--minlength=${parseInt(config.discMinLengthSec, 10) || 0}`]
  if (config.discProfilePath) args.push(`--profile=${config.discProfilePath}`)
  args.push("mkv", `disc:${driveIndex}`, String(title.id), work)
  let op = ""
  let lastError = ""
  const r = await runCmd(makemkvBin(config), args, {
    onSpawn: (cp) => { activeRip = cp },
    onLine: (l) => {
      const pct = parseProgress(l)
      if (pct !== null) { onProgress(pct, op); return }
      const pc = parseRobotLine(l)
      if (pc && (pc.type === "PRGC" || pc.type === "PRGT")) { op = pc.fields[2] || op; return }
      const m = messageText(l)
      if (m && /error|fail|could not|cannot/i.test(m.text)) lastError = m.text
    },
  })
  activeRip = null
  const made = existsSync(work) ? readdirSync(work).filter((f) => f.toLowerCase().endsWith(".mkv")) : []
  if (!made.length) {
    try { rmSync(work, { recursive: true, force: true }) } catch {}
    return { ok: false, error: cliError(r, "Rip") || lastError || `MakeMKV produced no file (exit ${r.code})` }
  }
  const src = join(work, made[0])
  let name = made[0]
  if (/^title_t\d+\.mkv$/i.test(name)) name = `${label}_${name.replace(/^title_/i, "")}`
  let dest = join(outDir, name)
  for (let n = 2; existsSync(dest); n++) dest = join(outDir, name.replace(/\.mkv$/i, ` (${n}).mkv`))
  renameSync(src, dest)
  try { rmSync(work, { recursive: true, force: true }) } catch {}
  if (r.code !== 0 && statSync(dest).size === 0) return { ok: false, file: dest, error: lastError || `exit ${r.code}` }
  return { ok: true, file: dest, error: r.code !== 0 ? lastError || `MakeMKV exit ${r.code}` : undefined }
}

/** Compares the ripped MKV with the disc title: were all audio and subtitle tracks kept? */
export async function checkRippedTracks(file: string, title: DiscTitle, config: AppConfig): Promise<{ ok: boolean; message: string }> {
  const r = await runCmd(config.mkvmergePath, ["-J", file], { timeoutMs: 60_000 })
  if (r.error || r.code !== 0) return { ok: true, message: "track check skipped (mkvmerge unavailable)" }
  let summary
  try { summary = parseMkvmergeJson(JSON.parse(r.stdout)) } catch { summary = null }
  if (!summary) return { ok: true, message: "track check skipped" }
  return compareRippedTracks(title, summary.tracks)
}

/**
 * Compares the ripped file with the disc title. MakeMKV derives a "forced only" variant from
 * every PGS track and drops it when it holds no forced captions, so those variants are optional:
 * only the full subtitle tracks must all be there.
 */
export function compareRippedTracks(title: DiscTitle, tracks: { type: string; lang?: string }[]): { ok: boolean; message: string } {
  const subs = title.streams.filter((s) => s.type === "subtitle")
  const wantA = title.streams.filter((s) => s.type === "audio").length
  const wantS = subs.filter((s) => !s.forcedOnly).length
  const gotA = tracks.filter((t) => t.type === "audio").length
  const gotS = tracks.filter((t) => t.type === "subtitle").length
  const lostLangs = titleAudioLangs(title).filter((l) => !tracks.some((t) => t.type === "audio" && t.lang === l))
  if (gotA >= wantA && gotS >= wantS && !lostLangs.length) return { ok: true, message: `${gotA} audio · ${gotS} subtitle tracks` }
  return {
    ok: false,
    message: `only ${gotA}/${wantA} audio, ${gotS}/${wantS} subtitle tracks${lostLangs.length ? ` – missing ${lostLangs.join(",")}` : ""}`,
  }
}

export async function ejectDisc(drive: DriveInfo): Promise<void> {
  if (process.platform === "darwin") {
    // diskutil targets exactly this drive; drutil only the first one (and blocks while MakeMKV holds it)
    if (drive.device) await runCmd("diskutil", ["eject", drive.device.replace("/dev/rdisk", "/dev/disk")], { timeoutMs: 60_000 })
    else await runCmd("drutil", ["eject"], { timeoutMs: 60_000 })
  }
  else if (drive.device) await runCmd("eject", [drive.device.replace("/dev/r", "/dev/")], { timeoutMs: 30_000 })
}

// ── MakeMKV track selection rule ────────────────────────────────────────────

/** Keeps every audio and subtitle track (3D MVC video excluded). */
export const ALL_TRACKS_RULE = "+sel:all,-sel:mvcvideo"

export function makemkvSettingsPath(): string {
  if (process.env.JELLYFILE_MAKEMKV_SETTINGS) return process.env.JELLYFILE_MAKEMKV_SETTINGS
  const mac = join(homedir(), "Library", "MakeMKV", "settings.conf")
  const unix = join(homedir(), ".MakeMKV", "settings.conf")
  if (process.platform === "darwin" && existsSync(mac)) return mac
  return existsSync(unix) ? unix : process.platform === "darwin" ? mac : unix
}

export function readSelectionRule(path = makemkvSettingsPath()): string | null {
  if (!existsSync(path)) return null
  const m = readFileSync(path, "utf-8").match(/^\s*app_DefaultSelectionString\s*=\s*"(.*)"\s*$/m)
  return m ? m[1] : null
}

/**
 * True only if an explicit rule is set that does not keep everything. Without a rule MakeMKV
 * uses its built-in default, which (as seen in the MakeMKV GUI) already ticks all tracks of
 * a title – so no warning then; the track check after ripping catches real losses.
 */
export function ruleDropsTracks(rule: string | null): boolean {
  return rule !== null && rule.trim() !== "" && !keepsAllTracks(rule)
}

export function keepsAllTracks(rule: string | null): boolean {
  return !!rule && /\+sel:all/.test(rule) && !/-sel:(audio|subtitle)/.test(rule)
}

/**
 * Sets app_DefaultSelectionString to ALL_TRACKS_RULE. A backup of the original file is kept
 * once as settings.conf.jellyfile-backup. Only called on explicit user request.
 */
export function writeAllTracksRule(path = makemkvSettingsPath()): string {
  const line = `app_DefaultSelectionString = "${ALL_TRACKS_RULE}"`
  const exists = existsSync(path)
  const content = exists ? readFileSync(path, "utf-8") : ""
  if (exists && !existsSync(`${path}.jellyfile-backup`)) copyFileSync(path, `${path}.jellyfile-backup`)
  const next = /^\s*app_DefaultSelectionString\s*=.*$/m.test(content)
    ? content.replace(/^\s*app_DefaultSelectionString\s*=.*$/m, line)
    : content.replace(/\s*$/, "") + (content ? "\n" : "") + line + "\n"
  if (!exists) mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, next, "utf-8")
  return path
}
