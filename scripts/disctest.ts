/**
 * Disc ripping tests (MakeMKV service) against a fake makemkvcon.
 *   bun run scripts/disctest.ts
 */
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { AppConfig } from "../src/types"
import { defaultConfig } from "../src/config"
import {
  parseRobotLine, parseDrives, parseDiskutilInfo, explainOpenFailure, parseDiscInfo, parseDuration, parseProgress, defaultSelection, discLabel, ripTargetDir,
  listDrives, readDisc, ripTitle, checkRippedTracks, readSelectionRule, keepsAllTracks, ruleDropsTracks, writeAllTracksRule, ALL_TRACKS_RULE,
  titleAudioLangs, titleSubLangs, compareRippedTracks,
} from "../src/services/makemkv"
import { createFakeMakemkv, MOVIE_DISC, TV_DISC, DRIVES } from "./fixtures/fakeMakemkv"

const tmp = mkdtempSync(join(tmpdir(), "jellyfile-disc-"))
const HAS_MKVMERGE = spawnSync("which", ["mkvmerge"]).status === 0
const fake = createFakeMakemkv(join(tmp, "fake"))
process.env.JELLYFILE_FORCE_MAKEMKV_DRIVES = "1" // use the fake makemkvcon instead of diskutil
const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  ...defaultConfig(), makemkvconPath: fake.bin, mkvmergePath: HAS_MKVMERGE ? "mkvmerge" : "mkvmerge-missing",
  sourceDir: join(tmp, "movies_in"), tvSourceDir: join(tmp, "tv_in"), ...over,
})

const tests: { name: string; fn: () => Promise<void> | void }[] = []
const test = (name: string, fn: () => Promise<void> | void) => tests.push({ name, fn })

test("robot lines: quoted fields with commas and escaped quotes", () => {
  assert.deepEqual(parseRobotLine('TINFO:0,2,0,"Film, Teil \\"2\\""')?.fields, ["0", "2", "0", 'Film, Teil "2"'])
  assert.equal(parseRobotLine("garbage"), null)
  assert.equal(parseDuration("2:05:13"), 7513)
  assert.equal(parseDuration("44:10"), 2650)
  assert.equal(parseProgress("PRGV:100,32768,65536"), 50)
  assert.equal(parseProgress("MSG:1,2"), null)
})

test("drives: disc state, empty slots ignored", () => {
  const d = parseDrives(DRIVES + '\nDRV:2,0,999,1,"Other drive","",""')
  assert.equal(d.length, 2)
  assert.deepEqual([d[0].index, d[0].hasDisc, d[0].discName, d[0].device], [0, true, "DER_FILM", "/dev/rdisk4"])
  assert.equal(d[1].hasDisc, false)
})

test("disc info: titles, streams, languages", () => {
  const disc = parseDiscInfo(MOVIE_DISC)
  assert.equal(disc.type, "Blu-ray disc")
  assert.equal(disc.name, "Der Film: Extended")
  assert.equal(disc.titles.length, 3)
  const t0 = disc.titles[0]
  assert.equal(t0.durationSec, 7513)
  assert.equal(t0.chapters, 24)
  assert.equal(t0.sourceFile, "00800.mpls")
  assert.deepEqual(titleAudioLangs(t0), ["de", "en", "fr", "es"])
  assert.deepEqual(titleSubLangs(t0), ["de", "en", "fr"])
  assert.equal(t0.streams.find((s) => s.type === "audio")?.channels, "5.1")
})

test("default selection: movie = longest title WITH German audio, not the longest overall", () => {
  const disc = parseDiscInfo(MOVIE_DISC)
  assert.deepEqual(defaultSelection(disc.titles, "movie", cfg()), [0])
  assert.deepEqual(defaultSelection(disc.titles, "movie", cfg({ metadataLanguage: "en" })), [1])
  // no title with the language → longest overall
  assert.deepEqual(defaultSelection(disc.titles, "movie", cfg({ metadataLanguage: "ja" })), [1])
})

test("default selection: tv = episode-length titles, no play-all, no duplicates", () => {
  const disc = parseDiscInfo(TV_DISC)
  assert.deepEqual(defaultSelection(disc.titles, "tv", cfg()), [1, 2, 3])
  assert.deepEqual(defaultSelection(disc.titles, "tv", cfg({ discEpisodeMaxMin: "200" })), [0, 1, 2, 3])
})

test("labels and targets", () => {
  const disc = parseDiscInfo(TV_DISC)
  assert.equal(discLabel(disc), "Better Call Saul - Season 2 Disc 1")
  assert.equal(discLabel({ type: "", name: "", volumeName: "", titles: [] }), "Disc")
  assert.equal(ripTargetDir("tv", "X", cfg()), join(tmp, "tv_in", "X"))
  assert.equal(ripTargetDir("movie", "X", cfg()), join(tmp, "movies_in"))
})

test("fake makemkvcon: list drives, read disc with the same --minlength", async () => {
  const r = await listDrives(cfg())
  assert.equal(r.error, undefined)
  assert.equal(r.drives.length, 1)
  const disc = await readDisc(cfg({ discMinLengthSec: "300" }), 0)
  assert.equal(disc.titles.length, 3)
  assert.match(readFileSync(fake.log, "utf-8"), /--minlength=300 info disc:0/)
})

test("missing makemkvcon gives a clear error", async () => {
  const r = await listDrives(cfg({ makemkvconPath: join(tmp, "nope") }))
  assert.match(r.error || "", /makemkvcon not found/)
  await assert.rejects(readDisc(cfg({ makemkvconPath: join(tmp, "nope") }), 0), /makemkvcon not found/)
})

test("rip: progress, generic name gets the disc label, never overwrites", async () => {
  const out = join(tmp, "rip_out"); mkdirSync(out, { recursive: true })
  const disc = parseDiscInfo(MOVIE_DISC)
  const pcts: number[] = []
  const r1 = await ripTitle(cfg({ discMinLengthSec: "300" }), 0, disc.titles[0], out, "Der Film - Extended", (p) => pcts.push(p))
  assert.ok(r1.ok, r1.error)
  assert.equal(pcts[pcts.length - 1], 100)
  assert.match(readFileSync(fake.log, "utf-8"), /--minlength=300 mkv disc:0 0 /)
  const r2 = await ripTitle(cfg(), 0, disc.titles[0], out, "Der Film - Extended", () => {})
  const files = readdirSync(out).sort()
  assert.deepEqual(files, ["Der Film - Extended_t00 (2).mkv", "Der Film - Extended_t00.mkv"], "temp folder removed, no overwrite")
  assert.ok(r2.file?.endsWith("(2).mkv"))
})

test("rip failure: error message from MakeMKV, no leftovers", async () => {
  const out = join(tmp, "rip_fail"); mkdirSync(out, { recursive: true })
  process.env.FAKE_FAIL = "1"
  try {
    const r = await ripTitle(cfg(), 0, parseDiscInfo(MOVIE_DISC).titles[0], out, "X", () => {})
    assert.equal(r.ok, false)
    assert.match(r.error || "", /scratched disc/)
    assert.deepEqual(readdirSync(out), [])
  } finally { delete process.env.FAKE_FAIL }
})

test("track check: complete vs. missing languages", async () => {
  if (!HAS_MKVMERGE || readFileSync(join(fake.dir, "rip.mkv")).length < 100) { console.log("     (skipped: mkvmerge/ffmpeg missing)"); return }
  const file = join(fake.dir, "rip.mkv")
  const tv = parseDiscInfo(TV_DISC)
  const ok = await checkRippedTracks(file, tv.titles[1], cfg()) // deu + eng audio, no subs
  assert.ok(ok.ok, ok.message)
  const movie = parseDiscInfo(MOVIE_DISC)
  const bad = await checkRippedTracks(file, movie.titles[0], cfg()) // 4 audio + 3 subs expected
  assert.equal(bad.ok, false)
  assert.match(bad.message, /2\/4 audio, 1\/3 subtitle.*missing fr,es/)
})

test("MakeMKV selection rule: detect, write with backup, keep other settings", () => {
  const p = join(tmp, "settings.conf")
  assert.equal(readSelectionRule(p), null)
  assert.equal(keepsAllTracks(null), false)
  assert.equal(ruleDropsTracks(null), false, "no rule = MakeMKV default, no warning")
  writeFileSync(p, 'app_Key = "T-xyz"\napp_DefaultSelectionString = "-sel:all,+sel:(favlang|nolang),-sel:subtitle"\n')
  assert.equal(keepsAllTracks(readSelectionRule(p)), false)
  assert.equal(ruleDropsTracks(readSelectionRule(p)), true)
  writeAllTracksRule(p)
  assert.equal(readSelectionRule(p), ALL_TRACKS_RULE)
  assert.ok(keepsAllTracks(readSelectionRule(p)))
  assert.match(readFileSync(p, "utf-8"), /app_Key = "T-xyz"/)
  assert.match(readFileSync(p + ".jellyfile-backup", "utf-8"), /-sel:subtitle/)
  // second write keeps the first backup
  writeAllTracksRule(p)
  assert.match(readFileSync(p + ".jellyfile-backup", "utf-8"), /-sel:subtitle/)
  const fresh = join(tmp, "new", "settings.conf")
  writeAllTracksRule(fresh)
  assert.ok(existsSync(fresh) && !existsSync(fresh + ".jellyfile-backup"))
})

test("diskutil: optical drive with/without disc, other disks ignored", () => {
  const d = parseDiskutilInfo({ OpticalDeviceType: "BD-ROM, BD-R", OpticalMediaType: "BD-ROM", MediaName: "PIONEER BD-RW BDR-UD04", VolumeName: "HUNT_FOR_RED_OCTOBER", DeviceNode: "/dev/disk6" })
  assert.deepEqual([d?.hasDisc, d?.discName, d?.device, d?.driveName], [true, "HUNT_FOR_RED_OCTOBER", "/dev/rdisk6", "PIONEER BD-RW BDR-UD04"])
  assert.equal(parseDiskutilInfo({ OpticalDeviceType: "DVD-ROM", DeviceNode: "/dev/disk5" })?.hasDisc, false)
  assert.equal(parseDiskutilInfo({ DeviceNode: "/dev/disk7", MediaName: "SSD" }), null)
})

test("real MakeMKV output: expired evaluation gives a clear reason", () => {
  const out = [
    'MSG:1005,0,1,"MakeMKV v2.0.0 darwin(arm64-release) started","%1 started","x"',
    'DRV:0,2,999,12,"BD-RE PIONEER BD-RW   BDR-UD04 1.11 SDDL021448WL","HUNT_FOR_RED_OCTOBER","/dev/rdisk6"',
    'MSG:5055,0,0,"Evaluation period has expired, shareware functionality unavailable.","x"',
    'MSG:5010,0,0,"Failed to open disc","Failed to open disc"', "TCOUNT:0",
  ].join("\n")
  assert.match(explainOpenFailure(out) || "", /evaluation period expired.*beta key/)
  assert.equal(parseDrives(out)[0].device, "/dev/rdisk6")
  assert.equal(explainOpenFailure('MSG:5010,0,0,"Failed to open disc","x"'), "MakeMKV: Failed to open disc")
})

test("readDisc corrects the drive index by device path", async () => {
  const drive = { index: 3, state: 2, driveName: "x", discName: "DER_FILM", device: "/dev/rdisk4", hasDisc: true }
  const disc = await readDisc(cfg(), drive)
  assert.equal(drive.index, 0, "index taken from the DRV line with the same device")
  assert.equal(disc.titles.length, 3)
})

test("real Blu-ray output (The Hunt for Red October): German main title preselected", () => {
  const disc = parseDiscInfo(readFileSync(join(import.meta.dir, "fixtures", "red_october_info.txt"), "utf-8"))
  assert.equal(disc.type, "Blu-ray disc")
  assert.equal(discLabel(disc), "The Hunt For Red October")
  assert.equal(disc.titles.length, 2)
  const main = disc.titles[0]
  assert.deepEqual([main.durationSec, main.chapters, main.sourceFile], [8108, 13, "00001.mpls"])
  assert.deepEqual(titleAudioLangs(main), ["en", "fr", "de", "it", "es"])
  assert.equal(main.streams.filter((s) => s.type === "audio").length, 7)
  assert.equal(titleSubLangs(main).length, 10)
  assert.deepEqual(defaultSelection(disc.titles, "movie", cfg()), [0])
  assert.equal(parseDrives(readFileSync(join(import.meta.dir, "fixtures", "red_october_info.txt"), "utf-8"))[0].device, "/dev/rdisk6")
})

test("real rip (The Hunt for Red October): empty forced-only subtitle variants are not missing tracks", () => {
  const main = parseDiscInfo(readFileSync(join(import.meta.dir, "fixtures", "red_october_info.txt"), "utf-8")).titles[0]
  const subs = main.streams.filter((s) => s.type === "subtitle")
  assert.equal(subs.length, 32)
  assert.equal(subs.filter((s) => s.forcedOnly).length, 16)
  // track list of the real MakeMKV rip (mkvmerge -J): 7 audio, 16 full + 5 non-empty forced subtitles
  const audio = ["en", "en", "fr", "de", "it", "es", "en"].map((lang) => ({ type: "audio", lang }))
  const sub = (n: number) => Array.from({ length: n }, () => ({ type: "subtitle", lang: "en" }))
  const ok = compareRippedTracks(main, [{ type: "video", lang: "en" }, ...audio, ...sub(21)])
  assert.deepEqual(ok, { ok: true, message: "7 audio · 21 subtitle tracks" })
  assert.equal(compareRippedTracks(main, [...audio, ...sub(15)]).ok, false)
  const noGerman = compareRippedTracks(main, [...audio.filter((a) => a.lang !== "de"), { type: "audio", lang: "en" }, ...sub(16)])
  assert.equal(noGerman.ok, false)
  assert.match(noGerman.message, /missing de/)
})

async function main() {
  let passed = 0
  for (const t of tests) {
    try { await t.fn(); passed++; console.log("ok  ", t.name) }
    catch (e) { console.error("FAIL", t.name); console.error(e); process.exit(1) }
  }
  console.log(`\nAll ${passed} disc checks passed.`)
}
main()
