import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import type { AppConfig } from "./types"

/** Config file next to the project; JELLYFILE_CONFIG overrides the path (used by tests). */
export function configPath(): string {
  return process.env.JELLYFILE_CONFIG || join(import.meta.dir, "..", "config.json")
}

export function defaultConfig(): AppConfig {
  return {
    // AI
    llmProvider: "gemini",
    tvLlmProvider: "gemini",
    geminiApiKey: process.env.GEMINI_API_KEY || "",
    geminiModel: "gemini-3.6-flash",
    groqApiKey: process.env.GROQ_API_KEY || "",
    groqModel: "openai/gpt-oss-120b",
    perplexityApiKey: process.env.PERPLEXITY_API_KEY || "",
    perplexityModel: "sonar-pro",
    ollamaBaseUrl: process.env.OLLAMA_BASE_URL || "http://localhost:11434",
    ollamaModel: process.env.OLLAMA_MODEL || "llama3",
    llmAutoRetry: "off",
    // Subtitles
    opensubsApiKey: "",
    opensubsUsername: "",
    opensubsPassword: "",
    subtitleLanguages: "de,en",
    // Metadata / artwork
    tmdbApiKey: process.env.TMDB_API_KEY || "",
    fanartApiKey: process.env.FANART_API_KEY || "",
    posterLanguages: "de,en,null",
    tmdbIdInFolder: "off",
    metadataLanguage: "de",
    // HandBrake
    handbrakePresetDVD: "HQ 480p30 Surround",
    handbrakePresetBluRay: "HQ 1080p30 Surround",
    handbrakePreset4K: "Super HQ 2160p60 4K HEVC Surround",
    // Tool paths
    handbrakePath: "HandBrakeCLI",
    mkvmergePath: "mkvmerge",
    mkvextractPath: "mkvextract",
    makemkvconPath: "makemkvcon",
    mediainfoPath: "mediainfo",
    ffprobePath: "ffprobe",
    // Movies
    sourceDir: process.env.SOURCE_DIR || "./input",
    outputDir: process.env.OUTPUT_DIR || "./output",
    folderPattern: "{title} ({year})",
    filePattern: "{title} ({year}) - [{format}]",
    // TV shows
    tvSourceDir: "./input_tv",
    tvOutputDir: "./output_tv",
    tvFolderPattern: "{show} ({year})",
    tvSeasonPattern: "Season {season}",
    tvEpisodePattern: "{show} ({year}) S{season}E{episode} - {title} - [{format}]",
    tvConversionMode: "mkv_only",
    tvPreferTmdbTitles: "on",
    // Disc ripping
    discKind: "movie",
    discMinLengthSec: "600",
    discEpisodeMinMin: "15",
    discEpisodeMaxMin: "75",
    discEject: "on",
    discProfilePath: "",
    // Music (experimental)
    musicSourceDir: "./input_music",
    musicOutputDir: "./output_music",
    musicFolderPattern: "{albumartist}/{album} ({year})",
    musicFilePattern: "{disc}{track} - {title}",
  }
}

const CHOICES: Partial<Record<keyof AppConfig, readonly string[]>> = {
  llmProvider: ["gemini", "groq", "perplexity", "ollama"],
  tvLlmProvider: ["gemini", "groq", "perplexity", "ollama"],
  llmAutoRetry: ["on", "off"],
  tmdbIdInFolder: ["on", "off"],
  tvPreferTmdbTitles: ["on", "off"],
  discEject: ["on", "off"],
  discKind: ["movie", "tv"],
  tvConversionMode: ["mkv_only", "keep_both", "mp4_only"],
}

/** Merges a parsed config file over the defaults and repairs invalid values. Unknown keys are kept. */
export function normalizeConfig(raw: any): AppConfig {
  const defaults = defaultConfig()
  const merged: any = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) }
  for (const key of Object.keys(defaults) as (keyof AppConfig)[]) {
    const def = defaults[key]
    if (typeof merged[key] !== typeof def || merged[key] === null) merged[key] = def
    const allowed = CHOICES[key]
    if (allowed && !allowed.includes(merged[key])) merged[key] = def
  }
  return merged as AppConfig
}

export function loadConfig(): AppConfig {
  const file = configPath()
  if (existsSync(file)) {
    try {
      return normalizeConfig(JSON.parse(readFileSync(file, "utf-8")))
    } catch (e) {
      // Never overwrite a broken config automatically: the user may still want its keys.
      console.error("Error parsing config.json, using defaults.", e)
      return defaultConfig()
    }
  }
  const defaults = defaultConfig()
  saveConfig(defaults)
  return defaults
}

/** Atomic write (tmp file + rename), so a crash never leaves a half-written config.json. */
export function saveConfig(config: AppConfig): void {
  const file = configPath()
  const tmp = `${file}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(config, null, 2), "utf-8")
    renameSync(tmp, file)
  } catch {
    writeFileSync(file, JSON.stringify(config, null, 2), "utf-8")
  }
}

export function choicesFor(key: keyof AppConfig): readonly string[] | undefined {
  return CHOICES[key]
}
