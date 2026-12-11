/**
 * UI test: drives the real app shell with OpenTUI's test renderer (no TTY needed).
 *   bun run scripts/uitest.ts
 * All network calls are mocked; external tools are configured as missing.
 */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTestRenderer } from "@opentui/core/testing"
import { createApp, type App } from "../src/app"
import { createModes } from "../src/modes"
import { defaultConfig } from "../src/config"
import { VERSION } from "../src/ui/theme"
import type { AppConfig } from "../src/types"
import { createFakeMakemkv } from "./fixtures/fakeMakemkv"

process.env.JELLYFILE_CONFIG = join(mkdtempSync(join(tmpdir(), "jf-ui-cfg-")), "config.json")

const tmp = mkdtempSync(join(tmpdir(), "jellyfile-ui-"))
process.env.JELLYFILE_MAKEMKV_SETTINGS = join(tmp, "makemkv-settings.conf")
process.env.JELLYFILE_FORCE_MAKEMKV_DRIVES = "1" // fake makemkvcon instead of the real drives (diskutil)

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    ...defaultConfig(),
    geminiApiKey: "g", tmdbApiKey: "", fanartApiKey: "", opensubsApiKey: "",
    handbrakePath: "HandBrakeCLI-missing", mkvmergePath: "mkvmerge-missing", mkvextractPath: "mkvextract-missing",
    makemkvconPath: "makemkvcon-missing", mediainfoPath: "mediainfo-missing", ffprobePath: "ffprobe-missing",
    ...over,
  }
}

// ---- fetch mock ---------------------------------------------------------------
const realFetch = globalThis.fetch
const llmAnswers: string[] = []
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input)
  const json = (data: any, status = 200) => ({
    ok: status < 400, status, headers: { get: () => null },
    json: async () => data, text: async () => JSON.stringify(data),
  })
  if (url.includes("generativelanguage.googleapis.com")) {
    const text = llmAnswers.shift() ?? "[]"
    return json({ candidates: [{ content: { parts: [{ text }] } }] })
  }
  return json({ error: "not mocked: " + url }, 404)
}) as any

// ---- harness --------------------------------------------------------------------
interface Harness {
  app: App
  frame: () => Promise<string>
  key: (name: string, sequence?: string) => Promise<void>
  type: (text: string) => Promise<void>
  quitCalls: () => number
  resize: (w: number, h: number) => void
}

const renderers: { destroy: () => void }[] = []

async function harness(cfg: AppConfig, width = 110, height = 42): Promise<Harness> {
  const t = await createTestRenderer({ width, height })
  renderers.push(t.renderer)
  let quits = 0
  const app = createApp(t.renderer, { config: cfg, modes: createModes(), persist: false, onQuit: () => { quits++ } })
  app.render()
  return {
    app,
    async frame() { await t.renderOnce(); return t.captureCharFrame() },
    async key(name, sequence) {
      await app.handleKey({ name, sequence: sequence ?? (name.length === 1 ? name : ""), ctrl: false, shift: false })
    },
    async type(text) {
      for (const ch of text) await app.handleKey({ name: ch.toLowerCase(), sequence: ch, ctrl: false, shift: false })
    },
    quitCalls: () => quits,
    resize: (w, h) => { t.resize(w, h); app.render() },
  }
}

const tests: { name: string; fn: () => Promise<void> }[] = []
const test = (name: string, fn: () => Promise<void>) => tests.push({ name, fn })

// ---- tests ----------------------------------------------------------------------
test("home: banner, grouped mode menu, footer", async () => {
  const h = await harness(config())
  const f = await h.frame()
  assert.ok(f.includes("██╗"), "banner visible")
  assert.ok(f.includes("Choose a mode"))
  for (const s of ["MOVIES", "TV SHOWS", "MUSIC", "Movie folder", "Disc ripping", "TV episodes", "Music (experimental)"]) {
    assert.ok(f.includes(s), `menu shows ${s}`)
  }
  assert.ok(f.includes(`v${VERSION}`))
})

test("home: arrows + enter open a mode, Esc returns to the menu", async () => {
  const h = await harness(config())
  await h.key("return")
  assert.equal(h.app.view, "mode")
  assert.equal(h.app.active?.id, "movies")
  let f = await h.frame()
  assert.ok(f.includes("Movie Disc Digitization Pipeline"))
  assert.ok(f.includes("Input Directory"))
  assert.ok(f.includes("START SCAN"))
  await h.key("escape")
  assert.equal(h.app.view, "home")
  await h.key("down"); await h.key("down")
  await h.key("return")
  assert.equal(h.app.active?.id, "tv")
  await h.key("escape")
  await h.key("4")
  assert.equal(h.app.active?.id, "music")
})

test("text input: typing 'q' edits instead of quitting; paste works; Esc cancels", async () => {
  const cfg = config({ sourceDir: "/old" })
  const h = await harness(cfg)
  await h.key("return") // movies
  await h.key("return") // edit Input Directory
  await h.key("backspace"); await h.key("backspace"); await h.key("backspace"); await h.key("backspace")
  await h.type("/quick")
  h.app.handlePaste("/pasted\n")
  assert.equal(h.quitCalls(), 0, "q inside an input must not quit")
  let f = await h.frame()
  assert.ok(f.includes("/quick/pasted_"), "edit buffer visible")
  await h.key("return")
  assert.equal(cfg.sourceDir, "/quick/pasted")
  await h.key("return")
  await h.type("xyz")
  await h.key("escape")
  assert.equal(cfg.sourceDir, "/quick/pasted", "Esc cancels the edit")
  assert.equal(h.app.view, "mode", "Esc in editor does not leave the mode")
})

test("settings: S opens the group of the active mode, toggles cycle, Esc returns", async () => {
  const cfg = config()
  const h = await harness(cfg)
  await h.key("3")
  await h.key("s")
  assert.equal(h.app.view, "settings")
  let f = await h.frame()
  assert.ok(f.includes("TV SHOWS"), "TV group visible")
  assert.ok(f.includes("TV Input Directory"))
  await h.key("escape")
  assert.equal(h.app.view, "mode")
  assert.equal(h.app.active?.id, "tv")
  await h.key("escape")
  await h.key("s")
  f = await h.frame()
  assert.ok(f.includes("MOVIES"), "from home: starts at the top")
  // walk to "AI Provider (movies)" (5th item) and cycle it
  for (let i = 0; i < 4; i++) await h.key("down")
  await h.key("return")
  assert.equal(cfg.llmProvider, "groq")
  await h.key("return"); await h.key("return"); await h.key("return")
  assert.equal(cfg.llmProvider, "gemini", "cycles through all providers")
})

test("settings: number fields reject text", async () => {
  const cfg = config()
  const h = await harness(cfg)
  await h.key("2") // disc
  await h.key("s")
  await h.key("down") // min title length
  await h.key("return")
  for (let i = 0; i < 5; i++) await h.key("backspace")
  await h.type("abc")
  await h.key("return")
  assert.equal(cfg.discMinLengthSec, "600")
  assert.ok(h.app.error.includes("whole number"))
})

test("movies: full flow with an MP4 (scan → AI titles → review edit → process)", async () => {
  const src = join(tmp, "movies_in"); const out = join(tmp, "movies_out")
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, "Inception_2010.mp4"), "x")
  const cfg = config({ sourceDir: src, outputDir: out })
  llmAnswers.push(JSON.stringify([{ original: "Inception_2010.mp4", title: "Inception", year: "2010" }]))
  const h = await harness(cfg)
  await h.key("1")
  await h.key("down"); await h.key("down"); await h.key("return") // START SCAN
  assert.equal(h.app.active?.currentStep(), "scan")
  await h.key("return") // scan
  let f = await h.frame()
  assert.ok(f.includes("Inception"), "scan shows the file")
  assert.ok(f.includes("2010"))
  await h.key("return") // → review
  assert.equal(h.app.active?.currentStep(), "review")
  await h.key("t")
  await h.type(" - Quantum")
  await h.key("return")
  f = await h.frame()
  assert.ok(f.includes("Inception - Quantum"), "title edit (with q) applied")
  assert.equal(h.quitCalls(), 0)
  await h.key("return") // → progress
  await h.key("return") // start
  f = await h.frame()
  assert.ok(f.includes("All processing tasks completed!"), f)
  const folder = join(out, "Inception - Quantum (2010)")
  assert.ok(existsSync(folder), "movie folder created")
  assert.ok(readdirSync(folder).includes("Inception - Quantum (2010) - [DVD-MP4].mp4"))
  await h.key("return")
  assert.equal(h.app.view, "home", "Enter after finishing returns to the menu")
})

test("movies: missing input dir gives a clear error, no crash", async () => {
  const h = await harness(config({ sourceDir: join(tmp, "does-not-exist") }))
  await h.key("1")
  await h.key("down"); await h.key("down"); await h.key("return")
  await h.key("return")
  assert.ok(h.app.error.includes("Input directory not found"))
})

test("quit: immediate when idle, confirmation while busy", async () => {
  const h = await harness(config())
  let release!: () => void
  const pending = h.app.ctx.runBusy("Long task", () => new Promise<void>((r) => { release = r }))
  await h.key("q")
  assert.equal(h.quitCalls(), 0, "first Q while busy only asks")
  const f = await h.frame()
  assert.ok(f.includes("press Q again"))
  await h.key("q")
  assert.equal(h.quitCalls(), 1, "second Q quits")
  release(); await pending
  const h2 = await harness(config())
  await h2.key("q")
  assert.equal(h2.quitCalls(), 1)
})

test("layout: compact header on small terminals, no crash on resize", async () => {
  const h = await harness(config(), 80, 24)
  let f = await h.frame()
  assert.ok(f.includes("JELLYFILE"), "compact title")
  assert.ok(!f.includes("██╗"), "no banner when small")
  assert.ok(f.includes("Movie folder"))
  h.resize(120, 45)
  f = await h.frame()
  assert.ok(f.includes("██╗"))
})

test("tv: scan → AI identify → review edits/conflicts → process", async () => {
  const src = join(tmp, "tv_in"); const out = join(tmp, "tv_out")
  mkdirSync(join(src, "Disc 1"), { recursive: true })
  writeFileSync(join(src, "Disc 1", "title_t00.mkv"), "x")
  writeFileSync(join(src, "Disc 1", "title_t01.mkv"), "x")
  writeFileSync(join(src, "Disc 1", "title_t02.mkv"), "x")
  const cfg = config({ tvSourceDir: src, tvOutputDir: out, tvLlmProvider: "gemini" })
  llmAnswers.push(JSON.stringify({
    show: { title: "Quantum Leap", year: "1989" },
    episodes: [
      { id: 1, season: 1, episode: 1, title: "Genesis", confidence: "high", note: "Runtime matches" },
      { id: 2, season: 1, episode: 1, title: "Genesis again", confidence: "low", note: "Duplicate?" },
      { id: 3, season: 1, episode: 2, title: "Play all", skip: true },
    ],
  }))
  const h = await harness(cfg)
  await h.key("3")
  let f = await h.frame()
  assert.ok(f.includes("Show (hint)") && f.includes("gemini with web search"), f)
  for (let i = 0; i < 5; i++) await h.key("down")
  await h.key("return") // START SCAN → scans right away
  f = await h.frame()
  assert.ok(f.includes("Disc 1/title_t00.mkv"), f)
  await h.key("return") // ask AI
  assert.equal(h.app.active?.currentStep(), "review", h.app.error)
  f = await h.frame()
  assert.ok(f.includes("Quantum Leap (1989)"))
  assert.ok(f.includes("S01E01") && f.includes("Genesis"))
  assert.ok(f.includes("– skip –"))
  assert.ok(f.includes("Runtime matches"), "AI note of the selected file")
  await h.key("return")
  assert.ok(h.app.error.includes("S01E01 is assigned more than once"), h.app.error)
  await h.key("down")
  await h.key("e")
  for (let i = 0; i < 10; i++) await h.key("backspace")
  await h.type("1x3")
  await h.key("return")
  f = await h.frame()
  assert.ok(f.includes("S01E03"), "episode code edited")
  await h.key("-")
  f = await h.frame()
  assert.ok(f.includes("S01E02"), "minus shifts the episode")
  await h.key("t")
  for (let i = 0; i < 20; i++) await h.key("backspace")
  await h.type("Quiet Quest")
  await h.key("return")
  assert.equal(h.quitCalls(), 0)
  await h.key("return") // → progress
  assert.equal(h.app.active?.currentStep(), "progress", h.app.error)
  await h.key("return") // process
  f = await h.frame()
  assert.ok(f.includes("All episodes processed!"), f)
  const season = join(out, "Quantum Leap (1989)", "Season 01")
  const files = readdirSync(season)
  assert.ok(files.includes("Quantum Leap (1989) S01E01 - Genesis - [DVD].mkv"), files.join(","))
  assert.ok(files.includes("Quantum Leap (1989) S01E02 - Quiet Quest - [DVD].mkv"), files.join(","))
  assert.equal(files.filter((x) => x.endsWith(".mkv")).length, 2, "skipped file not copied")
})

test("tv: missing AI key is shown on the start screen", async () => {
  const h = await harness(config({ tvLlmProvider: "perplexity", perplexityApiKey: "" }))
  await h.key("3")
  const f = await h.frame()
  assert.ok(f.includes("API key missing"))
})

async function until(h: Harness, cond: (f: string) => boolean, ms = 8000): Promise<string> {
  const end = Date.now() + ms
  let f = await h.frame()
  while (!cond(f) && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); f = await h.frame() }
  return f
}

test("disc: drive → default titles (German main movie) → rip → hand over to Movies", async () => {
  const fake = createFakeMakemkv(join(tmp, "fake_mkv"))
  const src = join(tmp, "disc_movies_in")
  writeFileSync(process.env.JELLYFILE_MAKEMKV_SETTINGS!, 'app_Key = "x"\napp_DefaultSelectionString = "-sel:all,+sel:favlang"\n')
  const cfg = config({ makemkvconPath: fake.bin, sourceDir: join(tmp, "elsewhere"), discEject: "off" })
  const h = await harness(cfg)
  cfg.sourceDir = src
  await h.key("2")
  assert.equal(h.app.active?.id, "disc")
  let f = await until(h, (x) => x.includes("DER_FILM"))
  assert.ok(f.includes("WH16NS40") && f.includes("DER_FILM"), f)
  assert.ok(f.includes("drops tracks"), "selection rule warning")
  await h.key("a")
  f = await h.frame()
  assert.ok(f.includes("Press Y to confirm"))
  await h.key("y")
  assert.match(require("node:fs").readFileSync(process.env.JELLYFILE_MAKEMKV_SETTINGS!, "utf-8"), /\+sel:all/)
  f = await h.frame()
  assert.ok(!f.includes("drops tracks"), "warning gone")
  await h.key("return") // read disc
  assert.equal(h.app.active?.currentStep(), "titles", h.app.error)
  f = await h.frame()
  assert.ok(f.includes("Der Film - Extended"), f)
  const lines = f.split("\n")
  assert.ok(lines.find((l) => l.includes("2:05:13"))?.includes("[x]"), "German title preselected")
  assert.ok(lines.find((l) => l.includes("2:10:00"))?.includes("[ ]"), "English-only cut not selected")
  assert.ok(f.includes("de,en,fr,es"))
  assert.ok(f.includes("1 selected"))
  await h.key("down"); await h.key("space", " ")
  f = await h.frame()
  assert.ok(f.includes("2 selected"))
  await h.key("space", " ")
  await h.key("return") // rip
  f = await until(h, (x) => x.includes("Disc done"))
  assert.ok(f.includes("DONE") && f.includes("Der Film - Extended_t0"), f)
  assert.deepEqual(readdirSync(src), ["Der Film - Extended_t00.mkv"])
  await h.key("p") // process → movies mode with the rip folder
  assert.equal(h.app.active?.id, "movies")
  assert.equal(cfg.sourceDir, src, "movies input dir is the rip target")
  f = await h.frame()
  assert.ok(f.includes("Input Directory"))
})

test("disc: missing makemkvcon is explained, Esc goes home", async () => {
  const h = await harness(config())
  await h.key("2")
  const f = await until(h, (x) => x.includes("makemkvcon not found"))
  assert.ok(f.includes("makemkvcon not found"), f)
  await h.key("return")
  assert.ok(h.app.error.includes("No drive"), h.app.error)
  await h.key("escape")
  assert.equal(h.app.view, "home")
})

test("music: scan (path guess) → fix album-wide year/artist → copy", async () => {
  const src = join(tmp, "music_in"); const out = join(tmp, "music_out")
  mkdirSync(join(src, "Mixtape"), { recursive: true })
  writeFileSync(join(src, "Mixtape", "01 - Band A - First.mp3"), "a")
  writeFileSync(join(src, "Mixtape", "02 - Band B - Second.mp3"), "b")
  writeFileSync(join(src, "Mixtape", "02. Band B - Second.mp3"), "b")
  const h = await harness(config({ musicSourceDir: src, musicOutputDir: out }))
  await h.key("4")
  let f = await h.frame()
  assert.ok(f.includes("Music (experimental)") && f.includes("START SCAN"), f)
  await h.key("down"); await h.key("down"); await h.key("return")
  assert.equal(h.app.active?.currentStep(), "review", h.app.error)
  f = await h.frame()
  assert.ok(f.includes("3 tracks") && f.includes("Various Artists") && f.includes("Mixtape"), f)
  assert.ok(f.includes("year"), "missing year shown")
  await h.key("y"); await h.type("1999"); await h.key("return")
  await h.key("b"); for (let i = 0; i < 20; i++) await h.key("backspace"); await h.type("DJ Test"); await h.key("return")
  f = await h.frame()
  assert.ok(f.includes("To:   DJ Test/Mixtape (1999)/01 - First.mp3"), f)
  await h.key("return")
  assert.ok(h.app.error.includes("same name"), h.app.error)
  await h.key("down"); await h.key("down"); await h.key("x")
  await h.key("return")
  assert.equal(h.app.active?.currentStep(), "progress", h.app.error)
  await h.key("return")
  f = await h.frame()
  assert.ok(f.includes("Done →"), f)
  assert.deepEqual(readdirSync(join(out, "DJ Test", "Mixtape (1999)")).sort(), ["01 - First.mp3", "02 - Second.mp3"])
  await h.key("return")
  assert.equal(h.app.view, "home")
})

async function main() {
  let passed = 0
  for (const t of tests) {
    try {
      await t.fn(); passed++; console.log("ok  ", t.name)
      while (renderers.length) { try { renderers.pop()!.destroy() } catch {} }
    } catch (e) {
      console.error("FAIL", t.name); console.error(e); process.exit(1)
    }
  }
  globalThis.fetch = realFetch
  console.log(`\nAll ${passed} UI checks passed.`)
  process.exit(0)
}
main()
