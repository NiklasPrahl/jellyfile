import type { AppConfig } from "./types"

/**
 * Settings schema for the settings screen. Groups are ordered: first the modes, then the
 * shared services. When the settings are opened from inside a mode, the cursor jumps to
 * that mode's group.
 */

export type SettingKind = "text" | "secret" | "toggle" | "choice" | "number"

export interface SettingItem {
  key: keyof AppConfig
  label: string
  kind: SettingKind
  /** one-line help shown above the list while the item is selected */
  hint?: string
}

export interface SettingGroup {
  id: string
  label: string
  items: SettingItem[]
}

const MOVIE_TOKENS = "Tokens: {title} {year} {format} {tmdb}"
const TV_TOKENS = "Tokens: {show} {year} {season} {episode} {title} {format} {tmdb}"

export const SETTINGS_GROUPS: SettingGroup[] = [
  {
    id: "movies",
    label: "Movies",
    items: [
      { key: "sourceDir", label: "Input Directory", kind: "text", hint: "Folder with ripped movie files (MKV/MP4)" },
      { key: "outputDir", label: "Output Directory", kind: "text", hint: "Jellyfin-ready movie folders are created here" },
      { key: "folderPattern", label: "Folder Pattern", kind: "text", hint: MOVIE_TOKENS },
      { key: "filePattern", label: "File Pattern", kind: "text", hint: MOVIE_TOKENS + " – must start like the folder pattern" },
      { key: "llmProvider", label: "AI Provider (movies)", kind: "choice", hint: "Provider for movie title resolution" },
    ],
  },
  {
    id: "tv",
    label: "TV Shows",
    items: [
      { key: "tvSourceDir", label: "TV Input Directory", kind: "text", hint: "Episode files; one subfolder per disc is fine" },
      { key: "tvOutputDir", label: "TV Output Directory", kind: "text", hint: "Show folders with season subfolders are created here" },
      { key: "tvFolderPattern", label: "Show Folder Pattern", kind: "text", hint: TV_TOKENS },
      { key: "tvSeasonPattern", label: "Season Folder Pattern", kind: "text", hint: "Tokens: {season} (two digits) – Jellyfin default: Season {season}" },
      { key: "tvEpisodePattern", label: "Episode File Pattern", kind: "text", hint: TV_TOKENS + " – must contain S{season}E{episode}" },
      { key: "tvLlmProvider", label: "AI Provider (TV)", kind: "choice", hint: "Needs web search: gemini, groq (gpt-oss) or perplexity; ollama has none" },
      { key: "tvPreferTmdbTitles", label: "Prefer TMDB episode titles", kind: "toggle", hint: "Use TMDB's episode titles when available (manual edits always win)" },
      { key: "tvConversionMode", label: "Default conversion", kind: "choice", hint: "mkv_only recommended: Jellyfin handles episode versions poorly" },
    ],
  },
  {
    id: "disc",
    label: "Disc Ripping (MakeMKV)",
    items: [
      { key: "discKind", label: "Default disc type", kind: "choice", hint: "movie: rip into the movie input dir, tv: into TV input dir/<disc>" },
      { key: "discMinLengthSec", label: "Min title length (s)", kind: "number", hint: "MakeMKV --minlength; shorter titles are ignored" },
      { key: "discEpisodeMinMin", label: "TV episode min (min)", kind: "number", hint: "Default selection for TV discs: titles at least this long" },
      { key: "discEpisodeMaxMin", label: "TV episode max (min)", kind: "number", hint: "…and at most this long" },
      { key: "discEject", label: "Eject after rip", kind: "toggle" },
      { key: "discProfilePath", label: "MakeMKV profile (opt.)", kind: "text", hint: "Optional --profile file; track selection normally comes from MakeMKV's settings" },
    ],
  },
  {
    id: "music",
    label: "Music (experimental)",
    items: [
      { key: "musicSourceDir", label: "Music Input Directory", kind: "text" },
      { key: "musicOutputDir", label: "Music Output Directory", kind: "text" },
      { key: "musicFolderPattern", label: "Album Folder Pattern", kind: "text", hint: "Tokens: {albumartist} {artist} {album} {year}" },
      { key: "musicFilePattern", label: "Track File Pattern", kind: "text", hint: "Tokens: {disc} (\"1-\" on multi-disc albums) {track} {title} {artist}" },
    ],
  },
  {
    id: "ai",
    label: "AI Services",
    items: [
      { key: "geminiApiKey", label: "Gemini API Key", kind: "secret" },
      { key: "geminiModel", label: "Gemini Model", kind: "text" },
      { key: "groqApiKey", label: "Groq API Key", kind: "secret" },
      { key: "groqModel", label: "Groq Model", kind: "text", hint: "Web search (TV) only works with openai/gpt-oss-* models" },
      { key: "perplexityApiKey", label: "Perplexity API Key", kind: "secret" },
      { key: "perplexityModel", label: "Perplexity Model", kind: "text" },
      { key: "ollamaBaseUrl", label: "Ollama Base URL", kind: "text" },
      { key: "ollamaModel", label: "Ollama Model", kind: "text" },
      { key: "llmAutoRetry", label: "Auto-Retry on overload", kind: "toggle", hint: "Retry every 2 minutes on 5xx/network errors" },
    ],
  },
  {
    id: "metadata",
    label: "Metadata & Artwork (TMDB / fanart.tv)",
    items: [
      { key: "tmdbApiKey", label: "TMDB API Key", kind: "secret" },
      { key: "fanartApiKey", label: "fanart.tv API Key (opt.)", kind: "secret" },
      { key: "metadataLanguage", label: "Metadata Language", kind: "text", hint: "e.g. de – titles, NFO text and AI answers" },
      { key: "posterLanguages", label: "Poster Langs (de,en,null)", kind: "text" },
      { key: "tmdbIdInFolder", label: "TMDB ID in names", kind: "toggle" },
    ],
  },
  {
    id: "subtitles",
    label: "Subtitles",
    items: [
      { key: "subtitleLanguages", label: "Subtitle Languages", kind: "text", hint: "External .srt files, e.g. de,en" },
      { key: "opensubsApiKey", label: "OpenSubtitles API Key", kind: "secret" },
      { key: "opensubsUsername", label: "OpenSubtitles User", kind: "text" },
      { key: "opensubsPassword", label: "OpenSubtitles Password", kind: "secret" },
    ],
  },
  {
    id: "handbrake",
    label: "HandBrake Presets",
    items: [
      { key: "handbrakePresetDVD", label: "DVD Preset", kind: "text" },
      { key: "handbrakePresetBluRay", label: "Blu-ray Preset", kind: "text" },
      { key: "handbrakePreset4K", label: "4K Preset", kind: "text" },
    ],
  },
  {
    id: "tools",
    label: "Tool Paths",
    items: [
      { key: "handbrakePath", label: "HandBrakeCLI Path", kind: "text" },
      { key: "makemkvconPath", label: "makemkvcon Path", kind: "text" },
      { key: "mkvmergePath", label: "mkvmerge Path", kind: "text" },
      { key: "mkvextractPath", label: "mkvextract Path", kind: "text" },
      { key: "mediainfoPath", label: "mediainfo Path", kind: "text", hint: "Optional; ffprobe/mkvmerge are used if MediaInfo is missing" },
      { key: "ffprobePath", label: "ffprobe Path", kind: "text" },
    ],
  },
]

export const ALL_SETTINGS: SettingItem[] = SETTINGS_GROUPS.flatMap((g) => g.items)

export function firstIndexOfGroup(groupId: string): number {
  let idx = 0
  for (const g of SETTINGS_GROUPS) {
    if (g.id === groupId) return idx
    idx += g.items.length
  }
  return 0
}
