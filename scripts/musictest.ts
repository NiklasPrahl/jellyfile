/**
 * Music (experimental) tests: tag parsing, path guessing, naming, copy.
 * Uses ffmpeg to create real tagged audio files if installed.
 *   bun run scripts/musictest.ts
 */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { AppConfig, MusicTrack } from "../src/types"
import { defaultConfig } from "../src/config"
import {
  parseTags, guessFromPath, splitNumber, buildTrack, computeTargets, scanMusic, runMusicCopy, findMusicConflicts, findAudioFiles,
} from "../src/services/music"

const tmp = mkdtempSync(join(tmpdir(), "jellyfile-music-"))
const HAS_FFMPEG = spawnSync("which", ["ffmpeg"]).status === 0 && spawnSync("which", ["ffprobe"]).status === 0
const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({ ...defaultConfig(), ffprobePath: "ffprobe", musicOutputDir: join(tmp, "out"), ...over })

const tests: { name: string; fn: () => Promise<void> | void }[] = []
const test = (name: string, fn: () => Promise<void> | void) => tests.push({ name, fn })

function audio(path: string, tags: Record<string, string>) {
  mkdirSync(join(path, ".."), { recursive: true })
  const meta = Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`])
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=22050:cl=mono", "-t", "0.2", ...meta, path])
  if (r.status !== 0) throw new Error(r.stderr.toString())
}

test("numbers and tags (case-insensitive, id3/vorbis variants)", () => {
  assert.deepEqual(splitNumber("3/12"), [3, 12])
  assert.deepEqual(splitNumber("07"), [7, 0])
  assert.deepEqual(splitNumber(""), [0, 0])
  const t = parseTags({ format: { tags: { ARTIST: "Daft Punk", album_artist: "Daft Punk", ALBUM: "Discovery", DATE: "2001-03-12", track: "3/14", disc: "1/2", TITLE: "Digital Love" } } })
  assert.deepEqual([t.artist, t.albumArtist, t.album, t.year, t.track, t.trackTotal, t.disc, t.discTotal, t.title], ["Daft Punk", "Daft Punk", "Discovery", "2001", 3, 14, 1, 2, "Digital Love"])
  const v = parseTags({ format: {}, streams: [{ codec_type: "audio", tags: { TRACKNUMBER: "5", DISCTOTAL: "2", COMPILATION: "1" } }] })
  assert.equal(v.track, 5); assert.equal(v.discTotal, 2); assert.equal(v.compilation, true)
})

test("guess from folder/file names", () => {
  const g = guessFromPath("/m/Daft Punk - Discovery (2001)/CD2/03 - Daft Punk - Digital Love.flac")
  assert.deepEqual([g.albumArtist, g.album, g.year, g.disc, g.track, g.artist, g.title], ["Daft Punk", "Discovery", "2001", 2, 3, "Daft Punk", "Digital Love"])
  const h = guessFromPath("/m/Random Album/1-07 Song Name.mp3")
  assert.deepEqual([h.album, h.disc, h.track, h.title], ["Random Album", 1, 7, "Song Name"])
  assert.equal(guessFromPath("/m/x/Intro.mp3").title, "Intro")
})

test("tags win over the path guess; missing fields are listed", () => {
  const tags = parseTags({ format: { tags: { artist: "Real Artist", title: "Real Title" } } })
  const t = buildTrack("/m/Guess - Album (1999)/02 - Guess Title.mp3", "/m", tags)
  assert.equal(t.artist, "Real Artist")
  assert.equal(t.title, "Real Title")
  assert.equal(t.album, "Album")
  assert.equal(t.year, "1999")
  assert.equal(t.track, 2)
  const bare = buildTrack("/m/loose/noise.mp3", "/m", null)
  assert.deepEqual(bare.missing, ["artist", "track", "year"])
})

const tr = (over: Partial<MusicTrack>): MusicTrack => ({
  id: crypto.randomUUID(), originalPath: "/m/a/1.flac", originalName: "a/1.flac", ext: ".flac", artist: "", albumArtist: "", album: "",
  year: "", track: 0, disc: 0, discTotal: 0, title: "", missing: [], targetRel: "", status: "pending", ...over,
})

test("targets: Jellyfin layout, multi-disc prefix, Various Artists, illegal characters", () => {
  const a = [
    tr({ originalPath: "/m/al/CD1/1.flac", artist: "AC/DC", albumArtist: "AC/DC", album: "Live: 1992", year: "1992", track: 1, disc: 1, title: "Thunderstruck?" }),
    tr({ originalPath: "/m/al/CD2/1.flac", artist: "AC/DC", albumArtist: "AC/DC", album: "Live: 1992", year: "1992", track: 1, disc: 2, title: "Hells Bells" }),
    tr({ originalPath: "/m/mix/1.mp3", ext: ".mp3", artist: "A", album: "Mix", track: 1, title: "One" }),
    tr({ originalPath: "/m/mix/2.mp3", ext: ".mp3", artist: "B", album: "Mix", track: 2, title: "Two" }),
    tr({ originalPath: "/m/single/x.mp3", ext: ".mp3", artist: "Solo", album: "", title: "Alone" }),
  ]
  computeTargets(a, cfg())
  assert.equal(a[0].targetRel, "ACDC/Live - 1992 (1992)/1-01 - Thunderstruck.flac")
  assert.equal(a[1].targetRel, "ACDC/Live - 1992 (1992)/2-01 - Hells Bells.flac")
  assert.equal(a[2].targetRel, "Various Artists/Mix/01 - One.mp3")
  assert.equal(a[3].albumArtist, "Various Artists")
  assert.equal(a[4].targetRel, "Solo/Unknown Album/Alone.mp3")
})

test("conflicts: two files with the same target", () => {
  const a = [tr({ album: "X", artist: "Y", track: 1, title: "Same" }), tr({ originalPath: "/m/a/2.flac", album: "X", artist: "Y", track: 1, title: "same" })]
  computeTargets(a, cfg())
  assert.equal(findMusicConflicts(a).size, 1)
  a[1].status = "skipped"
  assert.equal(findMusicConflicts(a).size, 0)
})

test("scan + copy with real files: tags, cover, never overwrite", async () => {
  if (!HAS_FFMPEG) { console.log("     (skipped: ffmpeg not installed)"); return }
  const src = join(tmp, "in")
  audio(join(src, "Daft Punk - Discovery (2001)", "01.mp3"), { artist: "Daft Punk", album_artist: "Daft Punk", album: "Discovery", date: "2001", track: "1/14", title: "One More Time" })
  audio(join(src, "Daft Punk - Discovery (2001)", "02.mp3"), { artist: "Daft Punk", album: "Discovery", date: "2001", track: "2/14", title: "Aerodynamic" })
  writeFileSync(join(src, "Daft Punk - Discovery (2001)", "Folder.JPG"), "jpeg")
  audio(join(src, "untagged", "05 - Some Band - Song.flac"), {})
  writeFileSync(join(src, "notes.txt"), "x")
  assert.equal(findAudioFiles(src).length, 3)
  const c = cfg()
  const tracks = await scanMusic(src, c)
  assert.equal(tracks.length, 3)
  const byTitle = Object.fromEntries(tracks.map((t) => [t.title, t]))
  assert.equal(byTitle["One More Time"].targetRel, "Daft Punk/Discovery (2001)/01 - One More Time.mp3")
  assert.equal(byTitle["Aerodynamic"].albumArtist, "Daft Punk", "album artist from the folder name")
  assert.equal(byTitle["Song"].artist, "Some Band")
  assert.equal(byTitle["Song"].track, 5)
  assert.deepEqual(byTitle["Song"].missing, ["year"])
  for (const t of tracks) t.status = "ready"
  await runMusicCopy(tracks, c, () => {})
  const album = join(c.musicOutputDir, "Daft Punk", "Discovery (2001)")
  assert.deepEqual(readdirSync(album).sort(), ["01 - One More Time.mp3", "02 - Aerodynamic.mp3", "cover.jpg"])
  assert.ok(existsSync(join(c.musicOutputDir, "Some Band", "untagged", "05 - Song.flac")))
  assert.ok(existsSync(join(src, "untagged", "05 - Some Band - Song.flac")), "source untouched")
  // second run: existing files are kept, reported
  writeFileSync(join(album, "01 - One More Time.mp3"), "mine")
  for (const t of tracks) t.status = "ready"
  await runMusicCopy(tracks, c, () => {})
  assert.equal(readFileSync(join(album, "01 - One More Time.mp3"), "utf-8"), "mine")
  assert.match(byTitle["One More Time"].error || "", /not overwritten/)
})

async function main() {
  let passed = 0
  for (const t of tests) {
    try { await t.fn(); passed++; console.log("ok  ", t.name) }
    catch (e) { console.error("FAIL", t.name); console.error(e); process.exit(1) }
  }
  console.log(`\nAll ${passed} music checks passed.`)
}
main()
