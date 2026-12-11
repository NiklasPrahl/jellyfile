/**
 * TV pipeline tests (services). Network is mocked; ffmpeg/ffprobe/mkvmerge are used if
 * installed to create and probe real test videos (otherwise those checks are skipped).
 *   bun run scripts/tvtest.ts
 */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync, cpSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import type { AppConfig, EpisodeFile, ShowInfo } from "../src/types"
import { defaultConfig } from "../src/config"
import { parseMediainfoJson, parseFfprobeJson, parseMkvmergeJson, probeMedia, describeForPrompt } from "../src/services/mediainfo"
import { findEpisodeFiles, scanEpisodes, buildEpisodePrompt, applyEpisodeAnswer, resolveEpisodes, findConflicts, validateForProcessing, codeFromName } from "../src/services/episodes"
import { extractJson, callLlmJson } from "../src/services/llm"
import { matchShow, verifyEpisodes, runtimePlausible, pickBestShow } from "../src/services/tvmeta"
import { showFolderName, seasonFolderName, episodeFileBase, parseEpisodeInput } from "../src/services/naming"
import { runTvPipeline } from "../src/services/tvPipeline"
import { buildEpisodeNfo, buildTvShowNfo } from "../src/services/tvnfo"

const tmp = mkdtempSync(join(tmpdir(), "jellyfile-tv-"))
const has = (cmd: string) => spawnSync("which", [cmd]).status === 0
const HAS_FFMPEG = has("ffmpeg") && has("ffprobe")
const HAS_MKVMERGE = has("mkvmerge") && has("mkvextract")

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  ...defaultConfig(),
  geminiApiKey: "g", groqApiKey: "q", perplexityApiKey: "p", tmdbApiKey: "", fanartApiKey: "", opensubsApiKey: "",
  handbrakePath: "HandBrakeCLI-missing", mediainfoPath: "mediainfo-missing",
  mkvmergePath: HAS_MKVMERGE ? "mkvmerge" : "mkvmerge-missing", mkvextractPath: HAS_MKVMERGE ? "mkvextract" : "x",
  ffprobePath: HAS_FFMPEG ? "ffprobe" : "ffprobe-missing",
  ...over,
})

const ep = (over: Partial<EpisodeFile> = {}): EpisodeFile => ({
  id: crypto.randomUUID(), originalPath: "/in/t00.mkv", originalName: "t00.mkv", group: "", sizeBytes: 1, sizeHuman: "1 MB",
  media: { source: "none", durationSec: 2640, tracks: [] }, detectedFormat: "Blu-ray", confirmedFormat: "Blu-ray",
  conversionMode: "mkv_only", episodeTitle: "", skip: false, status: "pending", ...over,
})

// ---- fetch mock -------------------------------------------------------------------
const requests: { url: string; body: any }[] = []
const llmAnswers: string[] = []
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input)
  let body: any = null
  try { body = init?.body ? JSON.parse(init.body) : null } catch {}
  requests.push({ url, body })
  const json = (data: any, status = 200) => ({
    ok: status < 400, status, headers: { get: () => null }, json: async () => data, text: async () => JSON.stringify(data),
  })
  if (url.includes("generativelanguage.googleapis.com")) {
    return json({ candidates: [{ content: { parts: [{ text: llmAnswers.shift() ?? "{}" }] } }] })
  }
  if (url.includes("api.groq.com") || url.includes("api.perplexity.ai")) {
    return json({ choices: [{ message: { content: llmAnswers.shift() ?? "{}" } }] })
  }
  if (url.includes("/search/tv")) {
    const q = new URL(url).searchParams.get("query")
    if (q === "Breaking Bad") return json({ results: [
      { id: 9999, name: "Breaking Bad Parody", first_air_date: "2015-01-01", popularity: 5 },
      { id: 1396, name: "Breaking Bad", original_name: "Breaking Bad", first_air_date: "2008-01-20", popularity: 90, poster_path: "/bb.jpg" },
    ] })
    return json({ results: [] })
  }
  if (url.includes("/tv/1396/external_ids")) return json({ tvdb_id: 81189, imdb_id: "tt0903747" })
  if (url.includes("/tv/1396/season/1/images")) return json({ posters: [{ file_path: "/s1.jpg", iso_639_1: "de", vote_average: 5 }] })
  if (url.includes("/tv/1396/season/1")) return json({ episodes: [
    { id: 62085, episode_number: 1, season_number: 1, name: "Der Einstieg", overview: "Walter...", air_date: "2008-01-20", runtime: 58, still_path: "/e1.jpg",
      crew: [{ job: "Director", department: "Directing", name: "Vince Gilligan" }, { job: "Writer", department: "Writing", name: "Vince Gilligan" }],
      guest_stars: [{ name: "Gast", character: "Rolle" }] },
    { id: 62086, episode_number: 2, season_number: 1, name: "Die Katze ist im Sack", air_date: "2008-01-27", runtime: 48, still_path: "/e2.jpg" },
    { id: 62087, episode_number: 3, season_number: 1, name: "Episode 3", air_date: "2008-02-10", runtime: 48 },
  ] })
  if (url.includes("/tv/1396/images")) return json({
    posters: [{ file_path: "/show_de.jpg", iso_639_1: "de", vote_average: 5 }],
    backdrops: [{ file_path: "/show_bg.jpg", iso_639_1: null, vote_average: 5 }],
    logos: [{ file_path: "/show_logo.jpg", iso_639_1: "de", vote_average: 5 }],
  })
  if (url.includes("/tv/1396?") || url.match(/\/tv\/1396$/)) return json({
    id: 1396, name: "Breaking Bad", original_name: "Breaking Bad", overview: "Ein Chemielehrer...", first_air_date: "2008-01-20",
    status: "Ended", vote_average: 8.9, genres: [{ name: "Drama" }], networks: [{ name: "AMC" }],
    external_ids: { tvdb_id: 81189, imdb_id: "tt0903747" }, credits: { cast: [{ name: "Bryan Cranston", character: "Walter White" }] },
    content_ratings: { results: [{ iso_3166_1: "DE", rating: "16" }] },
  })
  if (url.startsWith("https://image.tmdb.org/")) return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => JPEG.buffer }
  return json({ error: "not mocked " + url }, 404)
}) as any

const tests: { name: string; fn: () => void | Promise<void> }[] = []
const test = (name: string, fn: () => void | Promise<void>) => tests.push({ name, fn })

// ---- media info -------------------------------------------------------------------
test("parseMediainfoJson: duration, tracks, languages, chapters", () => {
  const s = parseMediainfoJson({ media: { track: [
    { "@type": "General", Duration: "2652.480", Title: "BREAKING_BAD_S1_D1" },
    { "@type": "Video", Format: "AVC", Width: "1920", Height: "1080" },
    { "@type": "Audio", Format: "AC-3", Language: "de", Channels: "6" },
    { "@type": "Audio", Format: "DTS", Format_Commercial_IfAny: "DTS-HD Master Audio", Language: "en", Channels: "6" },
    { "@type": "Text", Format: "PGS", Language: "de", Forced: "Yes" },
    { "@type": "Menu", extra: { _00_00_00_000: "Chapter 1", _00_05_00_000: "Chapter 2" } },
  ] } })!
  assert.equal(Math.round(s.durationSec), 2652)
  assert.equal(s.height, 1080)
  assert.equal(s.chapters, 2)
  assert.deepEqual(s.tracks.filter((t) => t.type === "audio").map((t) => t.lang), ["de", "en"])
  assert.equal(s.tracks.find((t) => t.type === "subtitle")!.forced, true)
  const line = describeForPrompt(s, 2 * 1024 ** 3)
  assert.ok(line.includes("44:12"), line)
  assert.ok(line.includes("de AC-3 5.1"))
  assert.ok(line.includes("Container-Titel"))
})

test("parseMkvmergeJson / parseFfprobeJson: ISO 639-2 codes become 639-1", () => {
  const m = parseMkvmergeJson({ container: { properties: { duration: 3_000_000_000, title: "T" } }, chapters: [{ num_entries: 5 }],
    tracks: [{ type: "video", codec: "AVC", properties: { pixel_dimensions: "720x576" } },
      { type: "audio", codec: "AC-3", properties: { language: "ger", audio_channels: 2 } },
      { type: "subtitles", codec: "SubRip/SRT", properties: { language: "eng" } }] })!
  assert.equal(m.durationSec, 3); assert.equal(m.chapters, 5); assert.equal(m.height, 576)
  assert.deepEqual(m.tracks.map((t) => t.lang), ["", "de", "en"])
  const f = parseFfprobeJson({ format: { duration: "12.5" }, chapters: [{}, {}], streams: [
    { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
    { codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
    { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "deu" } },
  ] })!
  assert.equal(f.tracks.filter((t) => t.type === "video").length, 1, "cover art is ignored")
  assert.equal(f.tracks[1].lang, "de")
})

function makeVideo(path: string, seconds: number, opts: { sub?: string; title?: string } = {}) {
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=1280x720:rate=10:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=duration=${seconds}`]
  if (opts.sub) args.push("-i", opts.sub)
  args.push("-map", "0", "-map", "1")
  if (opts.sub) args.push("-map", "2", "-c:s", "srt", "-metadata:s:s:0", "language=ger")
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-metadata:s:a:0", "language=ger")
  if (opts.title) args.push("-metadata", `title=${opts.title}`)
  args.push(path)
  const r = spawnSync("ffmpeg", args)
  if (r.status !== 0) throw new Error("ffmpeg failed: " + r.stderr.toString())
}

const discDir = join(tmp, "tv_in")
test("findEpisodeFiles: disc folders, natural sort, hidden files skipped", () => {
  mkdirSync(join(discDir, "Disc 2"), { recursive: true })
  mkdirSync(join(discDir, "Disc 1"), { recursive: true })
  const srt = join(tmp, "sub.srt")
  writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\nHallo\n")
  if (HAS_FFMPEG) {
    makeVideo(join(discDir, "Disc 1", "title_t10.mkv"), 3, { title: "BB_D1" })
    makeVideo(join(discDir, "Disc 1", "title_t2.mkv"), 2, { sub: srt })
    makeVideo(join(discDir, "Disc 2", "title_t00.mkv"), 1)
  } else {
    for (const f of ["Disc 1/title_t10.mkv", "Disc 1/title_t2.mkv", "Disc 2/title_t00.mkv"]) writeFileSync(join(discDir, f), "x")
  }
  writeFileSync(join(discDir, "Disc 1", "._title_t2.mkv"), "x")
  writeFileSync(join(discDir, "notes.txt"), "x")
  const found = findEpisodeFiles(discDir)
  assert.deepEqual(found.map((f) => `${f.group}/${f.path.split("/").pop()}`),
    ["Disc 1/title_t2.mkv", "Disc 1/title_t10.mkv", "Disc 2/title_t00.mkv"])
})

test("scanEpisodes + probeMedia on real files (mediainfo missing → ffprobe)", async () => {
  if (!HAS_FFMPEG) { console.log("     (skipped: ffmpeg not installed)"); return }
  const eps = await scanEpisodes(discDir, cfg())
  assert.equal(eps.length, 3)
  assert.equal(eps[0].media.source, "ffprobe")
  assert.ok(Math.abs(eps[0].media.durationSec - 2) < 0.5)
  assert.equal(eps[0].media.height, 720)
  assert.equal(eps[0].confirmedFormat, "Blu-ray")
  assert.equal(eps[0].conversionMode, "mkv_only", "TV default: MKV only")
  assert.ok(eps[0].media.tracks.some((t) => t.type === "subtitle" && t.lang === "de"))
  assert.equal(eps[1].media.containerTitle, "BB_D1")
  const viaMkvmerge = HAS_MKVMERGE ? await probeMedia(eps[0].originalPath, cfg({ ffprobePath: "nope" })) : null
  if (viaMkvmerge) assert.equal(viaMkvmerge.source, "mkvmerge")
})

test("codeFromName: existing SxxEyy codes are used as a start", () => {
  assert.deepEqual(codeFromName("Show.S02E05.mkv"), { season: 2, episode: 5, episodeEnd: undefined })
  assert.deepEqual(codeFromName("show s01e01-e02.mkv"), { season: 1, episode: 1, episodeEnd: 2 })
  assert.equal(codeFromName("title_t00.mkv"), null)
})

// ---- AI ------------------------------------------------------------------------------
test("extractJson: fences, prose, citations", () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(extractJson('Hier ist das Ergebnis [1]:\n{"a": [1, 2], "b": "x}"} Quellen: [2]'), { a: [1, 2], b: "x}" })
  assert.deepEqual(extractJson("[1,2]"), [1, 2])
  assert.throws(() => extractJson("nothing here"), /JSON Parse Error/)
})

test("buildEpisodePrompt: hint, durations, ids; no TMDB data", () => {
  const eps = [ep({ originalName: "title_t00.mkv", group: "Disc 1", media: { source: "ffprobe", durationSec: 2652, chapters: 7, tracks: [] } }), ep()]
  const p = buildEpisodePrompt({ title: "Breaking Bad", season: "1", year: "" }, eps, "de", true)
  assert.ok(p.includes("Serie: Breaking Bad"))
  assert.ok(p.includes("#1 | Ordner: Disc 1 | Datei: title_t00.mkv | Laufzeit 44:12 (2652 s)"))
  assert.ok(p.includes("#1 bis #2"))
  assert.ok(p.includes("Recherchiere im Web"))
  assert.ok(!/tmdb/i.test(p), "TMDB data must never be sent to the AI")
  assert.ok(buildEpisodePrompt({ title: "", season: "", year: "" }, eps, "de", false).includes("Websuche ist nicht verfügbar"))
})

test("applyEpisodeAnswer: ids, skip, multi-episode, sanitizing, edited titles kept", () => {
  const eps = [ep(), ep(), ep({ episodeTitle: "Mein Titel", titleEdited: true }), ep()]
  const show: ShowInfo = { title: "", year: "" }
  const n = applyEpisodeAnswer({
    show: { title: "Breaking Bad: Remastered", originalTitle: "Breaking Bad", year: "2008" },
    episodes: [
      { id: 1, season: 1, episode: 1, title: "Der Einstieg?", confidence: "high", note: "Laufzeit passt" },
      { id: "#2", season: 1, episode: 2, episodeEnd: 3, title: "Doppel", confidence: "medium" },
      { id: 3, season: 1, episode: 4, title: "KI Titel" },
      { id: 99, season: 9, episode: 9 },
    ],
  }, eps, show)
  assert.equal(n, 3)
  assert.equal(show.title, "Breaking Bad - Remastered")
  assert.equal(show.year, "2008")
  assert.equal(eps[0].episodeTitle, "Der Einstieg")
  assert.equal(eps[1].episodeEnd, 3)
  assert.equal(eps[2].episodeTitle, "Mein Titel", "manual title wins")
  assert.equal(eps[3].status, "pending", "not in answer")
})

test("resolveEpisodes: Gemini gets google_search, missing files are flagged", async () => {
  requests.length = 0
  llmAnswers.push("Ich habe recherchiert:\n```json\n" + JSON.stringify({ show: { title: "Breaking Bad", year: "2008" }, episodes: [
    { id: 1, season: 1, episode: 1, title: "Pilot" },
  ] }) + "\n```")
  const eps = [ep(), ep()]
  const show: ShowInfo = { title: "", year: "" }
  await resolveEpisodes(eps, { title: "", season: "", year: "" }, show, cfg({ tvLlmProvider: "gemini" }))
  const req = requests.find((r) => r.url.includes("generativelanguage"))!
  assert.deepEqual(req.body.tools, [{ google_search: {} }])
  assert.equal(req.body.generationConfig.responseMimeType, undefined, "no JSON mode together with search")
  assert.equal(eps[0].episodeTitle, "Pilot")
  assert.equal(eps[1].status, "error")
  assert.equal(show.title, "Breaking Bad")
})

test("Groq: browser_search tool, required; Perplexity: plain chat; Ollama has no search", async () => {
  requests.length = 0
  llmAnswers.push('{"episodes":[]}', '{"episodes":[]}')
  await resolveEpisodes([ep()], { title: "X", season: "", year: "" }, { title: "", year: "" }, cfg({ tvLlmProvider: "groq" })).catch(() => {})
  await resolveEpisodes([ep()], { title: "X", season: "", year: "" }, { title: "", year: "" }, cfg({ tvLlmProvider: "perplexity" })).catch(() => {})
  const groq = requests.find((r) => r.url.includes("groq"))!
  assert.deepEqual(groq.body.tools, [{ type: "browser_search" }])
  assert.equal(groq.body.tool_choice, "required")
  assert.equal(groq.body.response_format, undefined)
  const ppl = requests.find((r) => r.url.includes("perplexity"))!
  assert.equal(ppl.body.model, "sonar-pro")
})

test("callLlmJson: unparseable grounded answer is repaired by a second call without tools", async () => {
  requests.length = 0
  llmAnswers.push("Die Folge ist S01E01 (Pilot), keine JSON-Ausgabe.", '{"ok":true}')
  const r = await callLlmJson({ prompt: "x", webSearch: true, provider: "gemini" }, cfg())
  assert.deepEqual(r, { ok: true })
  const calls = requests.filter((q) => q.url.includes("generativelanguage"))
  assert.equal(calls.length, 2)
  assert.ok(calls[0].body.tools)
  assert.equal(calls[1].body.tools, undefined)
  assert.equal(calls[1].body.generationConfig.responseMimeType, "application/json")
})

// ---- TMDB -------------------------------------------------------------------------------
test("pickBestShow / matchShow: right show, tvdb id from external_ids", async () => {
  assert.equal(pickBestShow([{ id: 1, name: "Other", first_air_date: "2008" }], "Breaking Bad", "2008"), null)
  const show: ShowInfo = { title: "Breaking Bad", year: "2008" }
  assert.equal(await matchShow(show, cfg({ tmdbApiKey: "k" })), true)
  assert.equal(show.tmdbId, 1396)
  assert.equal(show.tvdbId, 81189)
  assert.ok(requests.some((r) => r.url.includes("language=de-DE")))
})

test("verifyEpisodes: titles from TMDB, runtime warning, missing episode, generic titles ignored", async () => {
  const show: ShowInfo = { title: "Breaking Bad", year: "2008", tmdbId: 1396 }
  const eps = [
    ep({ season: 1, episode: 1, episodeTitle: "Pilot", media: { source: "none", durationSec: 58 * 60, tracks: [] } }),
    ep({ season: 1, episode: 2, episodeTitle: "KI", media: { source: "none", durationSec: 20 * 60, tracks: [] } }),
    ep({ season: 1, episode: 9 }),
    ep({ season: 1, episode: 3, episodeTitle: "KI drei" }),
    ep({ season: 1, episode: 1, episodeEnd: 2, episodeTitle: "Edit", titleEdited: true, media: { source: "none", durationSec: 106 * 60, tracks: [] } }),
  ]
  await verifyEpisodes(eps, show, cfg({ tmdbApiKey: "k" }))
  assert.equal(eps[0].episodeTitle, "Der Einstieg")
  assert.equal(eps[0].tmdbCheck, "ok")
  assert.equal(eps[1].tmdbCheck, "runtime")
  assert.equal(eps[2].tmdbCheck, "missing")
  assert.equal(eps[3].episodeTitle, "KI drei", "generic 'Episode 3' does not replace the AI title")
  assert.equal(eps[4].episodeTitle, "Edit")
  assert.equal(eps[4].tmdbRuntime, 106)
  assert.equal(eps[4].tmdbCheck, "ok")
  assert.equal(runtimePlausible(44 * 60, 42), true)
  assert.equal(runtimePlausible(22 * 60, 42), false)
})

test("findConflicts / validateForProcessing", () => {
  const show: ShowInfo = { title: "X", year: "2000" }
  const a = ep({ season: 1, episode: 1, episodeEnd: 2 }), b = ep({ season: 1, episode: 2 }), c = ep({ skip: true })
  assert.deepEqual([...findConflicts([a, b, c]).keys()], ["S01E02"])
  assert.match(validateForProcessing([a, b, c], show)!, /S01E02 is assigned more than once/)
  b.episode = 3
  assert.equal(validateForProcessing([a, b, c], show), null)
  assert.match(validateForProcessing([a, ep()], show)!, /without season\/episode/)
  assert.match(validateForProcessing([a], { title: "", year: "" })!, /Show name missing/)
})

test("naming: show/season/episode", () => {
  const c = cfg()
  const show = { title: "Breaking Bad", year: "2008", tmdbId: 1396 }
  assert.equal(showFolderName(show, c), "Breaking Bad (2008)")
  assert.equal(showFolderName(show, cfg({ tmdbIdInFolder: "on" })), "Breaking Bad (2008) {tmdb-1396}")
  assert.equal(seasonFolderName(0, c), "Season 00")
  assert.equal(episodeFileBase(show, ep({ season: 1, episode: 3, episodeEnd: 4, episodeTitle: "A: B" }), "mp4", c),
    "Breaking Bad (2008) S01E03-E04 - A - B - [Blu-ray-MP4]")
  assert.equal(episodeFileBase(show, ep({ season: 1, episode: 3 }), "mkv", cfg({ tvEpisodePattern: "broken" })),
    "Breaking Bad (2008) S01E03 - [Blu-ray]", "invalid pattern falls back to the default")
  assert.deepEqual(parseEpisodeInput("2x05"), { season: 2, episode: 5, episodeEnd: undefined })
})

test("NFO builders: tvshow + multi-episode episodedetails", () => {
  const show: ShowInfo = { title: "Breaking Bad", year: "2008", tmdbId: 1396 }
  const x = buildTvShowNfo({ id: 1396, name: "Breaking Bad", overview: "A & B", first_air_date: "2008-01-20", external_ids: { tvdb_id: 81189 } }, show)
  assert.ok(x.includes("<tvshow>") && x.includes("<lockdata>false</lockdata>") && x.includes("A &amp; B"))
  assert.ok(x.includes('<uniqueid type="tvdb">81189</uniqueid>'))
  assert.ok(!x.includes("<lockedfields>"))
  const e = buildEpisodeNfo(ep({ season: 1, episode: 1, episodeEnd: 2, episodeTitle: "x" }), show,
    [{ id: 1, episode_number: 1, season_number: 1, name: "Eins" }, { id: 2, episode_number: 2, season_number: 1, name: "Zwei" }])
  assert.equal((e.match(/<episodedetails>/g) || []).length, 2)
  assert.ok(e.includes("<title>Eins</title>") && e.includes("<episode>2</episode>"))
})

test("runTvPipeline: season folders, extracted subs, NFOs, thumbs, show artwork; never overwrites", async () => {
  if (!HAS_FFMPEG) { console.log("     (skipped: ffmpeg not installed)"); return }
  const out = join(tmp, "tv_out")
  const c = cfg({ tvOutputDir: out, tmdbApiKey: "k" })
  const inDir = join(tmp, "tv_run_in")
  cpSync(discDir, inDir, { recursive: true })
  const eps = await scanEpisodes(inDir, c)
  const show: ShowInfo = { title: "Breaking Bad", year: "2008" }
  eps[0].season = 1; eps[0].episode = 1; eps[0].episodeTitle = "Der Einstieg"
  eps[1].season = 1; eps[1].episode = 2; eps[1].episodeTitle = "Die Katze ist im Sack"
  eps[2].skip = true
  const updates: string[] = []
  await runTvPipeline(eps, show, c, (_e, i, _p) => { updates.push(`${i}:${eps[i].status}`) })
  assert.deepEqual(eps.map((e) => e.status), ["done", "done", "skipped"], JSON.stringify(eps.map((e) => e.error)))
  const showDir = join(out, "Breaking Bad (2008)")
  const s1 = join(showDir, "Season 01")
  const files = readdirSync(s1).sort()
  const base1 = "Breaking Bad (2008) S01E01 - Der Einstieg - [Blu-ray]"
  assert.ok(files.includes(`${base1}.mkv`), files.join("\n"))
  assert.ok(files.includes(`${base1}.nfo`))
  assert.ok(files.includes(`${base1}-thumb.jpg`))
  if (HAS_MKVMERGE) assert.ok(files.includes(`${base1}.de.srt`), "German text subtitle extracted from the MKV")
  assert.ok(files.includes("poster.jpg"), "season poster")
  const showFiles = readdirSync(showDir)
  for (const f of ["tvshow.nfo", "poster.jpg", "backdrop.jpg", "logo.jpg"]) assert.ok(showFiles.includes(f), `${f} in show folder`)
  assert.ok(readFileSync(join(s1, `${base1}.nfo`), "utf-8").includes("<director>Vince Gilligan</director>"))
  assert.ok(updates.some((u) => u.startsWith("2:skipped")))
  // sources are moved, not copied: the next run must not process them again; skipped ones stay
  assert.deepEqual([existsSync(eps[0].originalPath), existsSync(eps[1].originalPath), existsSync(eps[2].originalPath)], [false, false, true])
  // second run (same files put back): nothing is overwritten, no errors, sources cleaned up
  cpSync(discDir, inDir, { recursive: true })
  writeFileSync(join(showDir, "tvshow.nfo"), "<tvshow>mine</tvshow>")
  for (const e of eps) if (!e.skip) e.status = "ready"
  await runTvPipeline(eps, show, c, () => {})
  assert.equal(readFileSync(join(showDir, "tvshow.nfo"), "utf-8"), "<tvshow>mine</tvshow>")
  assert.deepEqual(eps.map((e) => e.status), ["done", "done", "skipped"])
  assert.equal(existsSync(eps[0].originalPath), false)
})

async function main() {
  let passed = 0
  for (const t of tests) {
    try {
      await t.fn(); passed++; console.log("ok  ", t.name)
    } catch (e) {
      console.error("FAIL", t.name); console.error(e); process.exit(1)
    }
  }
  console.log(`\nAll ${passed} TV checks passed.`)
}
main()
