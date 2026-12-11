export type MediaFormat = "DVD" | "Blu-ray" | "Blu-ray-4K"
export type ConversionMode = "keep_both" | "mp4_only" | "mkv_only"
export type LlmProvider = "gemini" | "groq" | "perplexity" | "ollama"
export type Toggle = "on" | "off"
export type DiscKind = "movie" | "tv"

export type ItemStatus =
  | "pending"
  | "title-resolved"
  | "ready"
  | "converting"
  | "subtitles"
  | "organizing"
  | "artwork"
  | "done"
  | "skipped"
  | "error"

export interface MovieFile {
  id: string
  originalPath: string
  originalName: string
  sizeBytes: number
  sizeHuman: string
  detectedFormat: MediaFormat
  confirmedFormat: MediaFormat
  resolvedTitle: string
  resolvedYear: string
  keepMkv: boolean
  conversionMode: ConversionMode
  // TMDB match (optional, only filled when a TMDB API key is configured)
  tmdbId?: number
  tmdbTitle?: string
  tmdbYear?: string
  tmdbPoster?: string
  tmdbChecked?: boolean
  status: ItemStatus
  error?: string
}

// ── TV shows ────────────────────────────────────────────────────────────────

export interface MediaTrack {
  type: "video" | "audio" | "subtitle"
  /** ISO 639-1 where known ("de"), else "" */
  lang: string
  codec: string
  channels?: number
  title?: string
  forced?: boolean
  width?: number
  height?: number
}

/** Condensed technical facts about a video file (from MediaInfo, ffprobe or mkvmerge). */
export interface MediaSummary {
  source: "mediainfo" | "ffprobe" | "mkvmerge" | "none"
  durationSec: number
  containerTitle?: string
  chapters?: number
  width?: number
  height?: number
  tracks: MediaTrack[]
}

export interface EpisodeFile {
  id: string
  originalPath: string
  originalName: string
  /** folder relative to the TV input dir ("" = top level), usually one folder per disc */
  group: string
  sizeBytes: number
  sizeHuman: string
  media: MediaSummary
  detectedFormat: MediaFormat
  confirmedFormat: MediaFormat
  conversionMode: ConversionMode
  season?: number
  episode?: number
  /** last episode for multi-episode files (S01E01-E02) */
  episodeEnd?: number
  episodeTitle: string
  /** true if the user edited the title by hand (keeps it over TMDB titles) */
  titleEdited?: boolean
  skip: boolean
  confidence?: "high" | "medium" | "low"
  aiNote?: string
  tmdbEpisodeName?: string
  tmdbRuntime?: number
  tmdbAirDate?: string
  tmdbStill?: string
  /** result of the TMDB cross-check of season/episode/runtime */
  tmdbCheck?: "ok" | "runtime" | "missing"
  status: ItemStatus
  error?: string
}

export interface ShowInfo {
  title: string
  year: string
  originalTitle?: string
  tmdbId?: number
  tmdbName?: string
  tmdbYear?: string
  tvdbId?: number
  tmdbPoster?: string
  tmdbChecked?: boolean
}

// ── Disc ripping ────────────────────────────────────────────────────────────

export interface DiscStream {
  type: "video" | "audio" | "subtitle"
  lang: string
  langName: string
  codec: string
  channels?: string
  forced?: boolean
  /** MakeMKV's derived "forced only" variant of a subtitle track (dropped when empty) */
  forcedOnly?: boolean
}

export interface DiscTitle {
  /** MakeMKV title id (only valid together with the same --minlength) */
  id: number
  name: string
  durationSec: number
  chapters: number
  sizeBytes: number
  sizeHuman: string
  sourceFile: string
  segmentMap: string
  outputFile: string
  streams: DiscStream[]
}

export interface DiscInfo {
  type: string
  name: string
  volumeName: string
  titles: DiscTitle[]
}

export interface DriveInfo {
  index: number
  state: number
  driveName: string
  discName: string
  device: string
  hasDisc: boolean
}

// ── Music (experimental) ────────────────────────────────────────────────────

export interface MusicTrack {
  id: string
  originalPath: string
  originalName: string
  ext: string
  artist: string
  albumArtist: string
  album: string
  year: string
  track: number
  disc: number
  discTotal: number
  title: string
  missing: string[]
  targetRel: string
  status: ItemStatus
  error?: string
}

// ── Config ──────────────────────────────────────────────────────────────────

export interface AppConfig {
  // AI
  llmProvider: LlmProvider
  tvLlmProvider: LlmProvider
  geminiApiKey: string
  geminiModel: string
  groqApiKey: string
  groqModel: string
  perplexityApiKey: string
  perplexityModel: string
  ollamaBaseUrl: string
  ollamaModel: string
  /** Retry the LLM call every 2 min on transient errors (5xx / network). Default "off". */
  llmAutoRetry: Toggle
  // Subtitles
  opensubsApiKey: string
  opensubsUsername: string
  opensubsPassword: string
  subtitleLanguages: string
  // Metadata / artwork
  tmdbApiKey: string
  /** fanart.tv personal API key. Optional: fallback/extra source for textless backdrops, logos, landscapes. */
  fanartApiKey: string
  posterLanguages: string
  tmdbIdInFolder: Toggle
  /** language for titles, TMDB metadata and AI answers ("de") */
  metadataLanguage: string
  // HandBrake
  handbrakePresetDVD: string
  handbrakePresetBluRay: string
  handbrakePreset4K: string
  // Tool paths
  handbrakePath: string
  mkvmergePath: string
  mkvextractPath: string
  makemkvconPath: string
  mediainfoPath: string
  ffprobePath: string
  // Movies
  sourceDir: string
  outputDir: string
  folderPattern: string
  filePattern: string
  // TV shows
  tvSourceDir: string
  tvOutputDir: string
  tvFolderPattern: string
  tvSeasonPattern: string
  tvEpisodePattern: string
  tvConversionMode: ConversionMode
  tvPreferTmdbTitles: Toggle
  // Disc ripping
  discKind: DiscKind
  discMinLengthSec: string
  discEpisodeMinMin: string
  discEpisodeMaxMin: string
  discEject: Toggle
  discProfilePath: string
  // Music (experimental)
  musicSourceDir: string
  musicOutputDir: string
  musicFolderPattern: string
  musicFilePattern: string
}

export type ModeId = "movies" | "disc" | "tv" | "music"
