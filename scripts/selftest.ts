/**
 * Offline self-test (no network, no HandBrake/mkvtoolnix needed). All HTTP calls are mocked.
 *   bun run scripts/selftest.ts
 */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppConfig, MovieFile } from "../src/types"
import { defaultConfig } from "../src/config"
import { sanitizeTitle, folderName, fileName, fileBase, formatTag, startsWithFolder } from "../src/services/naming"
import { pickBest, pickPoster, pickBackdrop, matchMovie, matchTmdb, downloadPoster, downloadArtwork, sniffImageExt, hasPoster, hasBackdrop, hasLogo, hasLandscape, pickFanart, chooseArtworkUrls } from "../src/services/artwork"
import { organizeMovie } from "../src/services/organizer"
import { duplicateSubtitles } from "../src/services/subtitles"
import { runPipeline } from "../src/services/pipeline"
import { resolveTitles } from "../src/services/titles"
import { buildNfoXml, updateNfoXml, writeNfo, esc, resolveNfoPath } from "../src/services/nfo"
import { scanDirectory, detectFormat, extractBaseName, extractYear } from "../src/services/scanner"

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

const baseConfig = (over: Partial<AppConfig> = {}): AppConfig => ({
  ...defaultConfig(),
  llmProvider: "gemini", geminiApiKey: "g", groqApiKey: "", ollamaBaseUrl: "", ollamaModel: "",
  llmAutoRetry: "off",
  opensubsApiKey: "", opensubsUsername: "", opensubsPassword: "",
  tmdbApiKey: "", fanartApiKey: "", posterLanguages: "de,en,null", tmdbIdInFolder: "off",
  handbrakePresetDVD: "", handbrakePresetBluRay: "", handbrakePreset4K: "",
  handbrakePath: "HandBrakeCLI-does-not-exist", mkvmergePath: "mkvmerge-does-not-exist", mkvextractPath: "x",
  sourceDir: "", outputDir: "", folderPattern: "{title} ({year})", filePattern: "{title} ({year}) - [{format}]",
  ...over,
})
const movie = (over: Partial<MovieFile> = {}): MovieFile => ({
  id: "id1", originalPath: "/in/a.mkv", originalName: "a.mkv", sizeBytes: 1, sizeHuman: "1 MB",
  detectedFormat: "Blu-ray", confirmedFormat: "Blu-ray", resolvedTitle: "Der Pate", resolvedYear: "1972",
  keepMkv: true, conversionMode: "keep_both", status: "ready", ...over,
})

const tests: { name: string; fn: () => void | Promise<void> }[] = []
const test = (name: string, fn: () => void | Promise<void>) => { tests.push({ name, fn }) }

// ---- mock TMDB / Gemini ----------------------------------------------------
const calls: string[] = []
const mockFetch = async (input: any, init?: any) => {
  const url = String(input)
  calls.push(url)
  const json = (data: any, status = 200) => ({
    ok: status < 400, status, headers: { get: () => null },
    json: async () => data, text: async () => JSON.stringify(data),
  })
  if (url.includes("generativelanguage.googleapis.com")) {
    const text = JSON.stringify([
      { original: "a.mkv", title: "Star Wars: Episode IV", year: "1977" },
      { original: "b.mkv", title: "Was?/Wer*", year: "2001" },
    ])
    return json({ candidates: [{ content: { parts: [{ text }] } }] })
  }
  if (url.includes("/search/movie")) {
    const q = new URL(url).searchParams.get("query")
    if (q === "Der Pate") return json({ results: [
      { id: 999, title: "Der Pate 3", original_title: "The Godfather Part III", release_date: "1990-12-20", popularity: 80 },
      { id: 238, title: "Der Pate", original_title: "The Godfather", release_date: "1972-03-14", popularity: 90, poster_path: "/fallback.jpg" },
    ] })
    if (q === "Unbekannt") return json({ results: [] })
    return json({ results: [] })
  }
  if (url.includes("/movie/238/images")) return json({
    posters: [
      { file_path: "/en_low.jpg", iso_639_1: "en", vote_average: 3, vote_count: 5, width: 1000 },
      { file_path: "/de_low.jpg", iso_639_1: "de", vote_average: 5.1, vote_count: 9, width: 2000 },
      { file_path: "/de_best.png", iso_639_1: "de", vote_average: 5.5, vote_count: 12, width: 2000 },
      { file_path: "/none.jpg", iso_639_1: null, vote_average: 9, vote_count: 99, width: 2000 },
    ],
    backdrops: [
      { file_path: "/de_backdrop.jpg", iso_639_1: null, vote_average: 8.5, vote_count: 20, width: 3840 },
    ],
    logos: [
      { file_path: "/de_logo.png", iso_639_1: "de", vote_average: 7.0, vote_count: 10, width: 1000 },
    ],
  })
  // Full movie detail (append_to_response=credits,release_dates,videos) used by writeNfo
  if (url.includes("/movie/238") && url.includes("append_to_response")) return json({
    id: 238, title: "Der Pate", original_title: "The Godfather",
    original_language: "en", overview: "Eine Mafiageschichte.",
    vote_average: 8.7, release_date: "1972-03-14", runtime: 175,
    tagline: "Ein Angebot, das man nicht ablehnen kann.",
    imdb_id: "tt0068646",
    genres: [{ id: 80, name: "Krimi" }, { id: 18, name: "Drama" }],
    production_countries: [{ iso_3166_1: "US", name: "United States of America" }],
    production_companies: [{ id: 4, name: "Paramount Pictures" }],
    belongs_to_collection: { id: 230, name: "Der Pate Filmreihe" },
    credits: {
      crew: [
        { job: "Director", department: "Directing", name: "Francis Ford Coppola" },
        { job: "Screenplay", department: "Writing", name: "Mario Puzo" },
      ],
      cast: [
        { name: "Marlon Brando", character: "Don Vito Corleone" },
        { name: "Al Pacino", character: "Michael Corleone" },
      ],
    },
    videos: { results: [
      { site: "YouTube", type: "Trailer", key: "sY1S34973zA" },
    ] },
    release_dates: { results: [
      { iso_3166_1: "DE", release_dates: [{ certification: "16", type: 3 }] },
    ] },
  })
  if (url.includes("/movie/404/images")) return json({ posters: [], backdrops: [], logos: [] })
  // Movie 603: TMDB has only a backdrop with text and no logo -> fanart.tv fills the gaps
  if (url.includes("/movie/603/images")) return json({
    posters: [{ file_path: "/m603_poster.jpg", iso_639_1: "de", vote_average: 5, vote_count: 3, width: 2000 }],
    backdrops: [{ file_path: "/m603_de_text.jpg", iso_639_1: "de", vote_average: 5, vote_count: 3, width: 3840 }],
    logos: [],
  })
  if (url.startsWith("https://webservice.fanart.tv/v3/movies/603")) return json({
    moviebackground: [
      { id: "1", url: "https://assets.fanart.tv/fanart/bg_en.jpg", lang: "en", likes: "9" },
      { id: "2", url: "https://assets.fanart.tv/fanart/bg_textless.jpg", lang: "00", likes: "1" },
    ],
    hdmovielogo: [
      { id: "3", url: "https://assets.fanart.tv/fanart/logo_en.png", lang: "en", likes: "5" },
      { id: "4", url: "https://assets.fanart.tv/fanart/logo_de.png", lang: "de", likes: "2" },
    ],
    moviethumb: [{ id: "5", url: "https://assets.fanart.tv/fanart/thumb_de.jpg", lang: "de", likes: "1" }],
  })
  if (url.startsWith("https://webservice.fanart.tv/")) return json({ status: "error", "error message": "Not found" }, 404)
  if (url.startsWith("https://assets.fanart.tv/") && url.endsWith(".png"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => PNG.buffer }
  if (url.startsWith("https://assets.fanart.tv/") || url.startsWith("https://image.tmdb.org/t/p/original/m603_"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => JPEG.buffer }
  if (url.startsWith("https://image.tmdb.org/t/p/original/de_best.png"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => PNG.buffer }
  if (url.startsWith("https://image.tmdb.org/t/p/original/de_backdrop.jpg"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => JPEG.buffer }
  if (url.startsWith("https://image.tmdb.org/t/p/original/de_logo.png"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => PNG.buffer }
  if (url.startsWith("https://image.tmdb.org/t/p/original/fallback.jpg"))
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => JPEG.buffer }
  return json({ error: "not mocked: " + url }, 404)
}
;(globalThis as any).fetch = mockFetch

const tmp = mkdtempSync(join(tmpdir(), "jellyfile-test-"))
process.chdir(tmp) // pipeline_error.log goes here

// ---- naming -----------------------------------------------------------------
test("sanitizeTitle: colon, illegal chars, spaces, trailing dot", () => {
  assert.equal(sanitizeTitle("Star Wars: Episode IV"), "Star Wars - Episode IV")
  assert.equal(sanitizeTitle('Was?/Wer*  <ist> "das"|'), "WasWer ist das")
  assert.equal(sanitizeTitle("Abc... "), "Abc")
  assert.equal(sanitizeTitle("Schindler's Liste"), "Schindler's Liste")
})
test("formatTag: MP4 gets -MP4, 4K spelled Blu-ray-4K", () => {
  assert.equal(formatTag("Blu-ray-4K", "mkv"), "Blu-ray-4K")
  assert.equal(formatTag("Blu-ray-4K", "mp4"), "Blu-ray-4K-MP4")
  assert.equal(formatTag("DVD", ".MP4"), "DVD-MP4")
})
test("names without TMDB id", () => {
  const m = movie(); const c = baseConfig()
  assert.equal(folderName(m, c), "Der Pate (1972)")
  assert.equal(fileName(m, "mkv", c), "Der Pate (1972) - [Blu-ray].mkv")
  assert.equal(fileName(m, "mp4", c), "Der Pate (1972) - [Blu-ray-MP4].mp4")
  assert.ok(startsWithFolder(m, c))
})
test("names with 4K and missing year", () => {
  const m = movie({ confirmedFormat: "Blu-ray-4K", resolvedYear: "" }); const c = baseConfig()
  assert.equal(folderName(m, c), "Der Pate")
  assert.equal(fileName(m, "mp4", c), "Der Pate - [Blu-ray-4K-MP4].mp4")
})
test("TMDB id opt-in: folder and files carry {tmdb-ID}", () => {
  const m = movie({ tmdbId: 238 }); const c = baseConfig({ tmdbIdInFolder: "on" })
  assert.equal(folderName(m, c), "Der Pate (1972) {tmdb-238}")
  assert.equal(fileName(m, "mkv", c), "Der Pate (1972) {tmdb-238} - [Blu-ray].mkv")
  assert.ok(startsWithFolder(m, c))
  assert.equal(folderName(movie(), c), "Der Pate (1972)") // no id known -> no suffix
  assert.equal(folderName(m, baseConfig()), "Der Pate (1972)") // off -> no suffix
})
test("explicit {tmdb} placeholder in patterns", () => {
  const m = movie({ tmdbId: 5 }); const c = baseConfig({ folderPattern: "{title} ({year}) {tmdb}", filePattern: "{title} ({year}) {tmdb} - [{format}]" })
  assert.equal(folderName(m, c), "Der Pate (1972) {tmdb-5}")
  assert.equal(fileBase(movie(), "mkv", c), "Der Pate (1972) - [Blu-ray]")
})
test("NFC normalization (NFD input gives identical folder/file names)", () => {
  const nfd = "Gl\u0075\u0308cksstern"
  const m = movie({ resolvedTitle: nfd }); const c = baseConfig()
  assert.ok(startsWithFolder(m, c))
  assert.equal(folderName(m, c).startsWith("Gl\u00fccksstern"), true)
})

// ---- artwork ------------------------------------------------------------------
test("pickBest: title+year, rejects wrong year / no title match", () => {
  const cands: any[] = [
    { id: 1, title: "Der Pate 3", original_title: "The Godfather Part III", release_date: "1990-01-01", popularity: 50 },
    { id: 2, title: "Der Pate", original_title: "The Godfather", release_date: "1972-03-14", popularity: 90 },
  ]
  assert.equal(pickBest(cands, "Der Pate", "1972")?.id, 2)
  assert.equal(pickBest(cands, "Der Pate", "1990")?.id, 1) // contains-match with exact year
  assert.equal(pickBest(cands, "Der Pate", "2010"), null)
  assert.equal(pickBest(cands, "Etwas ganz anderes", "1972"), null)
})
test("pickPoster: language order de > en > null, best rating inside language", () => {
  const posters = [
    { file_path: "/en", iso_639_1: "en", vote_average: 9 },
    { file_path: "/de1", iso_639_1: "de", vote_average: 1 },
    { file_path: "/de2", iso_639_1: "de", vote_average: 2 },
    { file_path: "/nul", iso_639_1: null, vote_average: 10 },
  ]
  assert.equal(pickPoster(posters, ["de", "en", "null"]).file_path, "/de2")
  assert.equal(pickPoster(posters, ["null", "de"]).file_path, "/nul")
  assert.equal(pickPoster([posters[0]], ["de"]).file_path, "/en") // fallback: anything
  assert.equal(pickPoster([], ["de"]), null)
})
test("pickBackdrop: prefers 'null' (No Language / textless) over language backdrops", () => {
  const backdrops = [
    { file_path: "/de.jpg", iso_639_1: "de", vote_average: 9.5 },
    { file_path: "/en.jpg", iso_639_1: "en", vote_average: 8.0 },
    { file_path: "/textless.jpg", iso_639_1: null, vote_average: 7.0 },
  ]
  // Even with default ["de", "en", "null"], pickBackdrop puts "null" first
  assert.equal(pickBackdrop(backdrops, ["de", "en", "null"]).file_path, "/textless.jpg")
  // Falls back to language-specific backdrop if no null backdrop is present
  const withLangOnly = [
    { file_path: "/de.jpg", iso_639_1: "de", vote_average: 9.0 },
    { file_path: "/en.jpg", iso_639_1: "en", vote_average: 9.5 },
  ]
  assert.equal(pickBackdrop(withLangOnly, ["de", "en", "null"]).file_path, "/de.jpg")
  assert.equal(pickBackdrop([], ["de", "en", "null"]), null)
})
test("sniffImageExt", () => {
  assert.equal(sniffImageExt(JPEG), "jpg"); assert.equal(sniffImageExt(PNG), "png")
  assert.equal(sniffImageExt(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])), null)
})
test("matchMovie sets id/title/year; unknown title stays unmatched", async () => {
  const c = baseConfig({ tmdbApiKey: "abc" })
  const m = movie(); assert.equal(await matchMovie(m, c), true)
  assert.equal(m.tmdbId, 238); assert.equal(m.tmdbYear, "1972"); assert.equal(m.tmdbChecked, true)
  const u = movie({ resolvedTitle: "Unbekannt" }); assert.equal(await matchMovie(u, c), false)
  assert.equal(u.tmdbId, undefined); assert.equal(u.tmdbChecked, true)
  assert.ok(calls.some((u) => u.includes("api_key=abc") && u.includes("language=de-DE")))
})
test("bearer token (eyJ...) is sent as header, not as query", async () => {
  const seen: any[] = []
  const prev = (globalThis as any).fetch
  ;(globalThis as any).fetch = async (u: any, init: any) => { seen.push({ u: String(u), init }); return prev(u, init) }
  await matchMovie(movie(), baseConfig({ tmdbApiKey: "eyJhbGciOi.fake.token" }))
  ;(globalThis as any).fetch = prev
  assert.equal(seen[0].init.headers["Authorization"], "Bearer eyJhbGciOi.fake.token")
  assert.ok(!seen[0].u.includes("api_key="))
})
test("matchTmdb: progress callback + skips already checked", async () => {
  const c = baseConfig({ tmdbApiKey: "k" })
  const list = [movie(), movie({ resolvedTitle: "Unbekannt" }), movie({ tmdbChecked: true })]
  let last = 0
  await matchTmdb(list, c, (i) => { last = i })
  assert.equal(last, 2); assert.equal(list[0].tmdbId, 238)
})
test("downloadPoster: best German poster, saved unchanged as poster.png, never overwritten", async () => {
  const c = baseConfig({ tmdbApiKey: "k" })
  const dir = mkdtempSync(join(tmp, "m-")); const m = movie({ tmdbId: 238 })
  const r1 = await downloadPoster(m, dir, c)
  assert.equal(r1.ok, true); assert.ok(r1.file!.endsWith("poster.png"))
  assert.deepEqual(new Uint8Array(readFileSync(r1.file!)), PNG)
  const r2 = await downloadPoster(m, dir, c)
  assert.equal(r2.skipped, true) // already has poster
  assert.ok(hasPoster(dir))
  const dir2 = mkdtempSync(join(tmp, "m-")); writeFileSync(join(dir2, "poster.jpeg"), "mine")
  assert.equal((await downloadPoster(m, dir2, c)).skipped, true)
  assert.equal(readFileSync(join(dir2, "poster.jpeg"), "utf-8"), "mine")
  assert.equal((await downloadPoster(movie(), dir2, c)).ok, false) // no TMDB id
  const dir3 = mkdtempSync(join(tmp, "m-"))
  assert.equal((await downloadPoster(movie({ tmdbId: 404 }), dir3, c)).ok, false) // no posters, no fallback
})
test("downloadPoster: falls back to search poster_path", async () => {
  const prev = (globalThis as any).fetch
  ;(globalThis as any).fetch = async (u: any, i: any) =>
    String(u).includes("/images") ? { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ posters: [] }) } : prev(u, i)
  const dir = mkdtempSync(join(tmp, "m-"))
  const r = await downloadPoster(movie({ tmdbId: 238, tmdbPoster: "/fallback.jpg" }), dir, baseConfig({ tmdbApiKey: "k" }))
  ;(globalThis as any).fetch = prev
  assert.ok(r.ok && r.file!.endsWith("poster.jpg"))
})
test("downloadArtwork: downloads poster, backdrop, and logo into the movie folder", async () => {
  const c = baseConfig({ tmdbApiKey: "k" })
  const dir = mkdtempSync(join(tmp, "art-"))
  const m = movie({ tmdbId: 238 })

  const res = await downloadArtwork(m, dir, c)
  assert.equal(res.ok, true)
  assert.ok(hasPoster(dir), "poster exists")
  assert.ok(hasBackdrop(dir), "backdrop exists")
  assert.ok(hasLogo(dir), "logo exists")
  assert.ok(existsSync(join(dir, "poster.png")), "poster.png exists")
  assert.ok(existsSync(join(dir, "backdrop.jpg")), "backdrop.jpg exists")
  assert.ok(existsSync(join(dir, "logo.png")), "logo.png exists")

  // TMDB only has a textless backdrop -> no separate landscape (would duplicate the backdrop)
  assert.equal(res.landscape, undefined)
  assert.equal(hasLandscape(dir), false)

  // Second run downloads nothing new and keeps existing files
  const res2 = await downloadArtwork(m, dir, c)
  assert.equal(res2.ok, true)
  assert.equal(res2.poster ?? res2.backdrop ?? res2.logo ?? res2.landscape, undefined)

  // Skipped completely once every kind exists
  writeFileSync(join(dir, "landscape.jpg"), "mine")
  const res3 = await downloadArtwork(m, dir, c)
  assert.equal(res3.skipped, true)
  assert.equal(readFileSync(join(dir, "landscape.jpg"), "utf-8"), "mine")
})
test("pickFanart: language order, '00'/'' = textless, likes rank, fallback to any", () => {
  const imgs = [
    { url: "en", lang: "en", likes: "9" },
    { url: "de_low", lang: "de", likes: "1" },
    { url: "de_high", lang: "de", likes: "4" },
    { url: "none", lang: "00", likes: "2" },
    { url: "legacy_none", lang: "", likes: "7" },
  ]
  assert.equal(pickFanart(imgs, ["de", "en", "null"])!.url, "de_high")
  assert.equal(pickFanart(imgs, ["null", "de"])!.url, "legacy_none")
  assert.equal(pickFanart(imgs, ["fr"])!.url, "en") // nothing in fr -> most liked overall
  assert.equal(pickFanart([], ["de"]), null)
  assert.equal(pickFanart(undefined, ["de"]), null)
})
test("chooseArtworkUrls: TMDB textless backdrop wins, fanart fills gaps, landscape fallback", () => {
  const langs = ["de", "en", "null"]
  const fan = {
    moviebackground: [{ url: "F_BG", lang: "00", likes: 1 }],
    hdmovielogo: [{ url: "F_LOGO", lang: "de", likes: 1 }],
    moviethumb: [{ url: "F_THUMB", lang: "de", likes: 1 }],
    movieposter: [{ url: "F_POSTER", lang: "de", likes: 1 }],
  }
  const T = "https://image.tmdb.org/t/p/original"
  // TMDB complete with textless backdrop: TMDB everywhere, landscape from fanart thumb
  const full = { posters: [{ file_path: "/p.jpg", iso_639_1: "de" }], logos: [{ file_path: "/l.png", iso_639_1: "de" }],
    backdrops: [{ file_path: "/txt.jpg", iso_639_1: "de" }, { file_path: "/clean.jpg", iso_639_1: null }] }
  assert.deepEqual(chooseArtworkUrls(full, fan, langs),
    { poster: `${T}/p.jpg`, backdrop: `${T}/clean.jpg`, logo: `${T}/l.png`, landscape: "F_THUMB" })
  // TMDB without textless backdrop and without logo/poster: fanart.tv steps in
  const thin = { posters: [], logos: [], backdrops: [{ file_path: "/txt.jpg", iso_639_1: "de" }] }
  assert.deepEqual(chooseArtworkUrls(thin, fan, langs),
    { poster: "F_POSTER", backdrop: "F_BG", logo: "F_LOGO", landscape: "F_THUMB" })
  // No fanart.tv: backdrop with text as last resort, landscape = TMDB backdrop with text
  assert.deepEqual(chooseArtworkUrls(thin, null, langs, "/search.jpg"),
    { poster: `${T}/search.jpg`, backdrop: `${T}/txt.jpg`, logo: null, landscape: `${T}/txt.jpg` })
})
test("downloadArtwork: fanart.tv supplies textless backdrop, logo and landscape when TMDB lacks them", async () => {
  const dir = mkdtempSync(join(tmp, "fan-"))
  calls.length = 0
  const res = await downloadArtwork(movie({ tmdbId: 603 }), dir, baseConfig({ tmdbApiKey: "k", fanartApiKey: "f" }))
  assert.equal(res.ok, true)
  assert.ok(existsSync(join(dir, "poster.jpg")), "poster from TMDB")
  assert.ok(existsSync(join(dir, "backdrop.jpg")), "backdrop")
  assert.ok(existsSync(join(dir, "logo.png")), "logo from fanart.tv")
  assert.ok(existsSync(join(dir, "landscape.jpg")), "landscape from fanart.tv")
  assert.ok(calls.some((u) => u.includes("/fanart/bg_textless.jpg")), "textless fanart background preferred over liked 'en' one")
  assert.ok(calls.some((u) => u.includes("/fanart/logo_de.png")), "German logo preferred")
  assert.ok(calls.some((u) => u.includes("webservice.fanart.tv/v3/movies/603?api_key=f")), "fanart.tv queried by TMDB id")
})
test("downloadArtwork: without fanart.tv key, no fanart request and no duplicate landscape", async () => {
  const dir = mkdtempSync(join(tmp, "nofan-"))
  calls.length = 0
  const res = await downloadArtwork(movie({ tmdbId: 603 }), dir, baseConfig({ tmdbApiKey: "k" }))
  assert.equal(res.ok, true)
  assert.ok(!calls.some((u) => u.includes("fanart.tv")), "fanart.tv not contacted")
  assert.ok(existsSync(join(dir, "backdrop.jpg")), "TMDB backdrop with text as last resort")
  assert.equal(hasLandscape(dir), false, "landscape would be the same image as the backdrop")
  assert.equal(hasLogo(dir), false)
})
test("downloadArtwork: unknown movie on fanart.tv (404) still downloads TMDB artwork", async () => {
  const dir = mkdtempSync(join(tmp, "fan404-"))
  const res = await downloadArtwork(movie({ tmdbId: 238 }), dir, baseConfig({ tmdbApiKey: "k", fanartApiKey: "f" }))
  assert.equal(res.ok, true)
  assert.ok(hasPoster(dir) && hasBackdrop(dir) && hasLogo(dir))
  assert.equal(hasLandscape(dir), false)
})
test("hasBackdrop and hasLogo: identify existing image variations", () => {
  const d = mkdtempSync(join(tmp, "art-has-"))
  assert.equal(hasBackdrop(d), false)
  assert.equal(hasLogo(d), false)

  writeFileSync(join(d, "fanart.webp"), "fanart")
  assert.equal(hasBackdrop(d), true)

  writeFileSync(join(d, "clearlogo.png"), "clearlogo")
  assert.equal(hasLogo(d), true)
})

// ---- subtitles / organizer ----------------------------------------------------
test("duplicateSubtitles copies per language, never overwrites", () => {
  const d = mkdtempSync(join(tmp, "s-"))
  writeFileSync(join(d, "F - [Blu-ray].de.srt"), "de"); writeFileSync(join(d, "F - [Blu-ray].en.srt"), "en")
  writeFileSync(join(d, "F - [Blu-ray-MP4].en.srt"), "keep")
  assert.deepEqual(duplicateSubtitles(d, "F - [Blu-ray]", "F - [Blu-ray-MP4]"), ["de"])
  assert.equal(readFileSync(join(d, "F - [Blu-ray-MP4].en.srt"), "utf-8"), "keep")
})
test("organizeMovie: MKV + converted MP4 get matching names", () => {
  const out = mkdtempSync(join(tmp, "o-")); const src = mkdtempSync(join(tmp, "i-"))
  writeFileSync(join(src, "a.mkv"), "mkv"); writeFileSync(join(out, "conv.mp4"), "mp4")
  const m = movie({ originalPath: join(src, "a.mkv"), tmdbId: 238 })
  organizeMovie(m, out, baseConfig({ tmdbIdInFolder: "on" }), join(out, "conv.mp4"))
  assert.deepEqual(readdirSync(join(out, "Der Pate (1972) {tmdb-238}")).sort(),
    ["Der Pate (1972) {tmdb-238} - [Blu-ray-MP4].mp4", "Der Pate (1972) {tmdb-238} - [Blu-ray].mkv"])
  assert.equal(existsSync(join(src, "a.mkv")), false, "source MKV is moved out of the input folder")
})

test("organizeMovie: passthrough MKV and MP4 sources are moved, never left behind or overwritten", () => {
  const out = mkdtempSync(join(tmp, "o-")); const src = mkdtempSync(join(tmp, "i-"))
  writeFileSync(join(src, "u.mkv"), "dvd")
  const m = movie({ originalPath: join(src, "u.mkv"), conversionMode: "mkv_only" as any, confirmedFormat: "DVD" as any })
  organizeMovie(m, out, baseConfig(), undefined)
  assert.deepEqual(readdirSync(src), [], "input folder empty after passthrough")
  const dir = join(out, readdirSync(out)[0])
  assert.equal(readdirSync(dir).length, 1)
  // a leftover from the old copy behaviour: same file already in the library → only the source goes
  writeFileSync(join(src, "u.mkv"), "dvd")
  organizeMovie(m, out, baseConfig(), undefined)
  assert.deepEqual(readdirSync(src), [])
  // a different file in the library is never overwritten, and the source stays
  writeFileSync(join(src, "u.mkv"), "other cut")
  assert.throws(() => organizeMovie(m, out, baseConfig(), undefined), /already exists/)
  assert.equal(readFileSync(join(dir, readdirSync(dir)[0]), "utf-8"), "dvd")
  assert.ok(existsSync(join(src, "u.mkv")))
  writeFileSync(join(src, "v.mp4"), "mp4")
  organizeMovie(movie({ originalPath: join(src, "v.mp4"), conversionMode: "mp4_only" as any }), out, baseConfig(), undefined)
  assert.equal(existsSync(join(src, "v.mp4")), false)
})

// ---- scanner (MP4 & MKV detection) -------------------------------------------
test("scanner: MP4 files are detected with mp4_only mode, clean title, year, and format hints", () => {
  const src = mkdtempSync(join(tmp, "scan-"))
  writeFileSync(join(src, "Inception (2010) {tmdb-27205} - [Blu-ray-4K-MP4].mp4"), "fake")
  writeFileSync(join(src, "Matrix (1999) - [Blu-ray-MP4].mp4"), "fake")
  writeFileSync(join(src, "Movie_t00.mkv"), "fake")

  const scanned = scanDirectory(src, baseConfig())
  assert.equal(scanned.length, 3)

  const inception = scanned.find(m => m.originalName.startsWith("Inception"))!
  assert.equal(inception.conversionMode, "mp4_only")
  assert.equal(inception.keepMkv, false)
  assert.equal(inception.detectedFormat, "Blu-ray-4K")
  assert.equal(inception.resolvedTitle, "Inception")
  assert.equal(inception.resolvedYear, "2010")
  assert.equal(inception.tmdbId, 27205)

  const matrix = scanned.find(m => m.originalName.startsWith("Matrix"))!
  assert.equal(matrix.conversionMode, "mp4_only")
  assert.equal(matrix.keepMkv, false)
  assert.equal(matrix.detectedFormat, "Blu-ray")
  assert.equal(matrix.resolvedTitle, "Matrix")
  assert.equal(matrix.resolvedYear, "1999")

  const mkv = scanned.find(m => m.originalName.endsWith(".mkv"))!
  assert.equal(mkv.conversionMode, "keep_both")
  assert.equal(mkv.keepMkv, true)
  assert.equal(mkv.resolvedTitle, "Movie")
})

// ---- pipeline (no HandBrake, no mkvtoolnix): MP4 source ------------------------
test("pipeline: MP4 source -> folder, -MP4 tag, poster (no HandBrake even with mp4_only)", async () => {
  const out = mkdtempSync(join(tmp, "p-")); const src = mkdtempSync(join(tmp, "i-"))
  writeFileSync(join(src, "a.mp4"), "mp4")
  // Even with conversionMode: "mp4_only", HandBrake is NOT called (handbrakePath is an invalid path)
  const m = movie({ originalPath: join(src, "a.mp4"), originalName: "a.mp4", conversionMode: "mp4_only" })
  await runPipeline([m], baseConfig({ outputDir: out, tmdbApiKey: "k", tmdbIdInFolder: "on" }), () => {})
  assert.equal(m.status, "done")
  const files = readdirSync(join(out, "Der Pate (1972) {tmdb-238}")).sort()
  assert.deepEqual(files, [
    "Der Pate (1972) {tmdb-238} - [Blu-ray-MP4].mp4",
    "backdrop.jpg",
    "logo.png",
    "movie.nfo",
    "poster.png",
  ])
})

test("pipeline: MP4 source preserves local .srt subtitles into Jellyfin movie folder", async () => {
  const out = mkdtempSync(join(tmp, "p-sub-")); const src = mkdtempSync(join(tmp, "i-sub-"))
  writeFileSync(join(src, "film.mp4"), "mp4")
  writeFileSync(join(src, "film.de.srt"), "1\n00:00:01,000 --> 00:00:02,000\nHallo")
  writeFileSync(join(src, "film.en.srt"), "1\n00:00:01,000 --> 00:00:02,000\nHello")
  const m = movie({ originalPath: join(src, "film.mp4"), originalName: "film.mp4", conversionMode: "mp4_only" })
  await runPipeline([m], baseConfig({ outputDir: out, tmdbApiKey: "k", tmdbIdInFolder: "on" }), () => {})
  assert.equal(m.status, "done")
  const files = readdirSync(join(out, "Der Pate (1972) {tmdb-238}")).sort()
  assert.deepEqual(files, [
    "Der Pate (1972) {tmdb-238} - [Blu-ray-MP4].de.srt",
    "Der Pate (1972) {tmdb-238} - [Blu-ray-MP4].en.srt",
    "Der Pate (1972) {tmdb-238} - [Blu-ray-MP4].mp4",
    "backdrop.jpg",
    "logo.png",
    "movie.nfo",
    "poster.png",
  ])
})
test("pipeline: MKV source (mkvmerge missing) still organizes; TMDB failure never fails the movie", async () => {
  const out = mkdtempSync(join(tmp, "p-")); const src = mkdtempSync(join(tmp, "i-"))
  writeFileSync(join(src, "a.mkv"), "mkv")
  const m = movie({ originalPath: join(src, "a.mkv"), conversionMode: "mkv_only", resolvedTitle: "Unbekannt", resolvedYear: "2000" })
  await runPipeline([m], baseConfig({ outputDir: out, tmdbApiKey: "k" }), () => {})
  assert.equal(m.status, "done")
  assert.deepEqual(readdirSync(join(out, "Unbekannt (2000)")), ["Unbekannt (2000) - [Blu-ray].mkv"])
  assert.ok(existsSync(join(tmp, "pipeline_error.log")))
})

// ---- title resolution -----------------------------------------------------------
test("resolveTitles: LLM titles are sanitized for Jellyfin", async () => {
  const list = [movie({ originalName: "a.mkv", status: "pending" }), movie({ id: "2", originalName: "b.mkv", status: "pending" })]
  await resolveTitles(list, baseConfig(), () => {})
  assert.equal(list[0].resolvedTitle, "Star Wars - Episode IV")
  assert.equal(list[1].resolvedTitle, "WasWer")
  assert.equal(list[0].status, "title-resolved")
})

// ---- NFO generation ---------------------------------------------------------
test("buildNfoXml: contains required Jellyfin fields and lockdata=false", () => {
  const d = {
    id: 238, title: "Der Pate", original_title: "The Godfather",
    original_language: "en", overview: "Mafia.",
    vote_average: 8.7, release_date: "1972-03-14", runtime: 175,
    tagline: "Ein Angebot.", imdb_id: "tt0068646",
    genres: [{ name: "Krimi" }],
    production_countries: [{ name: "USA" }],
    production_companies: [{ name: "Paramount Pictures" }],
    belongs_to_collection: { name: "Der Pate Filmreihe" },
    credits: {
      crew: [{ job: "Director", department: "Directing", name: "Francis Ford Coppola" },
             { job: "Screenplay", department: "Writing", name: "Mario Puzo" }],
      cast: [{ name: "Marlon Brando", character: "Don Vito Corleone" },
             { name: "Al Pacino", character: "Michael Corleone" }],
    },
    videos: { results: [{ site: "YouTube", type: "Trailer", key: "abc123" }] },
    release_dates: { results: [{ iso_3166_1: "DE", release_dates: [{ certification: "16" }] }] },
  }
  const xml = buildNfoXml(d)
  assert.ok(xml.startsWith("<?xml"), "starts with XML declaration")
  assert.ok(xml.includes("<movie>") && xml.includes("</movie>"), "root element")
  assert.ok(xml.includes("<tmdbid>238</tmdbid>"), "tmdbid")
  assert.ok(xml.includes("<imdbid>tt0068646</imdbid>"), "imdbid")
  assert.ok(xml.includes("<title>Der Pate</title>"), "title")
  assert.ok(xml.includes("<originaltitle>The Godfather</originaltitle>"), "originaltitle")
  assert.ok(xml.includes("<director>Francis Ford Coppola</director>"), "director")
  assert.ok(xml.includes("<writer>Mario Puzo</writer>"), "writer")
  assert.ok(xml.includes("<mpaa>FSK-16</mpaa>"), "FSK rating")
  assert.ok(xml.includes("<year>1972</year>"), "year")
  assert.ok(xml.includes("<genre>Krimi</genre>"), "genre")
  assert.ok(xml.includes("<runtime>175</runtime>"), "runtime")
  assert.ok(xml.includes("<lockdata>false</lockdata>"), "lockdata is false")
  assert.ok(!xml.includes("<lockdata>true</lockdata>"), "lockdata is never true")
  assert.ok(xml.includes("plugin://plugin.video.youtube/play/?video_id=abc123"), "trailer")
  assert.ok(xml.includes("<name>Der Pate Filmreihe</name>"), "collection set")
  assert.ok(xml.includes("<name>Marlon Brando</name>"), "actor name")
  assert.ok(xml.includes("<role>Don Vito Corleone</role>"), "actor role")
})

test("NFO: title with special characters is properly XML-escaped", () => {
  const specialTitle = 'Tom & Jerry: <The "Movie"> \'2021\''
  const xml = buildNfoXml({}, { customTitle: specialTitle })
  assert.ok(
    xml.includes("<title>Tom &amp; Jerry: &lt;The &quot;Movie&quot;&gt; &apos;2021&apos;</title>"),
    "special characters & < > \" ' are escaped"
  )
  assert.ok(!xml.includes("<title>Tom & Jerry"), "raw & not in title")
  assert.ok(!xml.includes("<The"), "raw < not in title")
})

test("NFO: with custom title contains <lockedfields>Name</lockedfields> and <lockdata>false</lockdata>", () => {
  const xml = buildNfoXml({ title: "Original" }, { customTitle: "Mein eigener Titel" })
  assert.ok(xml.includes("<title>Mein eigener Titel</title>"), "custom title in XML")
  assert.ok(xml.includes("<lockdata>false</lockdata>"), "lockdata is false")
  assert.ok(!xml.includes("<lockdata>true</lockdata>"), "lockdata is not true")
  assert.ok(xml.includes("<lockedfields>Name</lockedfields>"), "lockedfields is Name")
})

test("NFO: without custom title contains NO <lockedfields> tag", () => {
  const xml = buildNfoXml({ title: "Der Pate" })
  assert.ok(xml.includes("<title>Der Pate</title>"), "standard title in XML")
  assert.ok(xml.includes("<lockdata>false</lockdata>"), "lockdata is false")
  assert.ok(!xml.includes("<lockedfields>"), "lockedfields tag must not be present without custom title")
})

test("NFO: never creates lockdata=true and never contains an image path", () => {
  const xml1 = buildNfoXml({ title: "Film", poster_path: "/img.jpg" }, { customTitle: "Film" })
  const xml2 = buildNfoXml({})

  for (const xml of [xml1, xml2]) {
    assert.ok(!xml.includes("<lockdata>true</lockdata>"), "never lockdata=true")
    assert.ok(!xml.includes("<art>"), "no <art> tag")
    assert.ok(!xml.includes("<thumb"), "no <thumb> tag")
    assert.ok(!xml.includes("<fanart"), "no <fanart> tag")
    assert.ok(!xml.includes("<poster"), "no <poster> tag")
  }
})

test("updateNfoXml: reads existing NFO, removes lockdata=true, keeps other tags, updates title and lockedfields", () => {
  const existing = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <plot>Ein großartiger Film über das Leben.</plot>
  <lockdata>true</lockdata>
  <title>Alter Titel</title>
  <lockedfields>Name|Overview|Genres</lockedfields>
  <art>
    <fanart>http://example.com/art.jpg</fanart>
  </art>
  <thumb aspect="poster">http://example.com/thumb.jpg</thumb>
  <director>Francis Ford Coppola</director>
  <year>1972</year>
</movie>
`
  const updated = updateNfoXml(existing, { customTitle: "Mein neuer Titel" })
  assert.ok(updated.includes("<title>Mein neuer Titel</title>"), "title updated")
  assert.ok(updated.includes("<lockdata>false</lockdata>"), "lockdata changed to false")
  assert.ok(!updated.includes("<lockdata>true</lockdata>"), "lockdata true removed")
  assert.ok(updated.includes("<lockedfields>Name</lockedfields>"), "lockedfields cleaned to Name")
  assert.ok(!updated.includes("Overview"), "Overview removed from lockedfields")
  assert.ok(!updated.includes("Genres"), "Genres removed from lockedfields")
  assert.ok(updated.includes("<plot>Ein großartiger Film über das Leben.</plot>"), "plot preserved")
  assert.ok(updated.includes("<director>Francis Ford Coppola</director>"), "director preserved")
  assert.ok(updated.includes("<year>1972</year>"), "year preserved")
  assert.ok(!updated.includes("<art>"), "art tag removed")
  assert.ok(!updated.includes("<thumb"), "thumb tag removed")
  assert.ok(!updated.includes("<fanart"), "fanart tag removed")
})

test("updateNfoXml: without custom title removes <lockedfields>", () => {
  const existing = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>Film</title>
  <lockdata>true</lockdata>
  <lockedfields>Name</lockedfields>
</movie>
`
  const updated = updateNfoXml(existing)
  assert.ok(updated.includes("<title>Film</title>"), "title kept")
  assert.ok(updated.includes("<lockdata>false</lockdata>"), "lockdata false")
  assert.ok(!updated.includes("<lockedfields>"), "lockedfields removed when no custom title")
})

test("updateNfoXml: allows additional locked fields when explicitly requested", () => {
  const existing = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>Film</title>
  <lockedfields>Name|Overview|Tagline</lockedfields>
</movie>
`
  const updated = updateNfoXml(existing, {
    customTitle: "Film Neu",
    lockedFields: ["Name", "Overview"],
  })
  assert.ok(updated.includes("<lockedfields>Name|Overview</lockedfields>"), "explicit lockedFields respected")
})

test("writeNfo: creates movie.nfo via mocked TMDB and updates existing NFO on second run", async () => {
  const dir = mkdtempSync(join(tmp, "nfo-"))
  const m = movie({ tmdbId: 238, resolvedTitle: "Der Pate" })
  const cfg = baseConfig({ tmdbApiKey: "k" })

  // 1. Initial write
  const res = await writeNfo(m, dir, cfg)
  assert.ok(res.ok, "first writeNfo succeeds")
  assert.ok(!res.updated, "first write is create, not update")
  assert.ok(existsSync(join(dir, "movie.nfo")), "movie.nfo created")
  let content = readFileSync(join(dir, "movie.nfo"), "utf-8")
  assert.ok(content.includes("<tmdbid>238</tmdbid>"), "tmdbid in file")
  assert.ok(content.includes("<title>Der Pate</title>"), "title in file")
  assert.ok(content.includes("<lockdata>false</lockdata>"), "lockdata false in created file")
  assert.ok(content.includes("<lockedfields>Name</lockedfields>"), "lockedfields Name in created file")

  // 2. Second call with updated title -> reads and updates existing file
  m.resolvedTitle = "Der Pate (Sonderedition)"
  const res2 = await writeNfo(m, dir, cfg)
  assert.ok(res2.ok, "second writeNfo succeeds")
  assert.ok(res2.updated, "second call updates existing NFO")
  content = readFileSync(join(dir, "movie.nfo"), "utf-8")
  assert.ok(content.includes("<title>Der Pate (Sonderedition)</title>"), "updated title in file")
  assert.ok(content.includes("<tmdbid>238</tmdbid>"), "tmdbid preserved")
  assert.ok(content.includes("<lockdata>false</lockdata>"), "lockdata remains false")
})

test("resolveNfoPath: supports movie.nfo and video-named NFO (Film.nfo neben Film.mkv)", () => {
  const dir = mkdtempSync(join(tmp, "nfopath-"))
  assert.equal(resolveNfoPath(dir), join(dir, "movie.nfo"), "defaults to movie.nfo")

  // Explicit filename option
  assert.equal(
    resolveNfoPath(dir, undefined, { filename: "Film.nfo" }),
    join(dir, "Film.nfo"),
    "uses explicit filename"
  )

  // useVideoFileName option
  assert.equal(
    resolveNfoPath(dir, { originalName: "Matrix (1999).mkv" }, { useVideoFileName: true }),
    join(dir, "Matrix (1999).nfo"),
    "uses video name when requested"
  )

  // Existing video-named NFO in directory takes precedence over default
  writeFileSync(join(dir, "Matrix (1999).nfo"), "<movie/>")
  assert.equal(
    resolveNfoPath(dir),
    join(dir, "Matrix (1999).nfo"),
    "finds existing .nfo in directory"
  )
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
  console.log(`\nAll ${passed} checks passed.`)
}
main()
