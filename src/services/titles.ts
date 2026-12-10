import type { MovieFile, AppConfig } from "../types"
import { logError } from "./log"
import { sanitizeTitle } from "./naming"
import { callLlm, extractJson, unwrapArray, type LlmCallOptions } from "./llm"

/** Movie title resolution (movie mode). The prompt is unchanged from earlier versions. */

export const MOVIE_PROMPT = (fileList: string) => `Du bist ein Experte für Filmdatenbanken. Ich gebe dir eine Liste von Videodateien mit ihren Dateigrößen. Für jede Datei:
1. Recherchiere den korrekten deutschen Filmtitel und das Erscheinungsjahr (Kinopremiere).
2. Nutze den offiziellen deutschen Verleihtitel (nicht den Originaltitel, sofern ein deutscher existiert).

Antworte ausschließlich als JSON-Array:
[
  {
    "original": "Filename.mkv",
    "title": "Filmtitel",
    "year": "1999"
  }
]

Regeln für den Titel:
- Korrekte deutsche Groß-/Kleinschreibung
- Sonderzeichen ' " , ? % & sind verboten. Ersetze & durch "and", alle anderen entfernen.
- Verboten sind außerdem < > / \\ | * Entferne sie. Einen Doppelpunkt ersetzt du durch " - " (z.B. "Star Wars - Episode IV").
- Umlaute sind erlaubt (ä, ö, ü, ß)

Hier sind die Dateien:
${fileList}`

export interface ResolveTitlesOptions {
  /** Called after each chunk completes: processed count, total. */
  onProgress?: (i: number, total: number) => void
  /** Called every second during a retry wait: seconds left, attempt number. */
  onRetry?: (secondsLeft: number, attempt: number) => void
  /** Abort the retry countdown immediately (e.g. user presses Q). */
  signal?: AbortSignal
}

async function resolveChunk(chunk: MovieFile[], config: AppConfig, opts: LlmCallOptions): Promise<any[]> {
  const fileList = chunk.map((m) => `- ${m.originalName} (${m.sizeHuman})`).join("\n")
  const text = await callLlm({ prompt: MOVIE_PROMPT(fileList), json: true, provider: config.llmProvider }, config, opts)
  return unwrapArray(extractJson(text || "[]"), ["original", "title"])
}

export async function resolveTitles(
  movies: MovieFile[],
  config: AppConfig,
  onProgressOrOpts?: ((i: number, total: number) => void) | ResolveTitlesOptions
): Promise<void> {
  const opts: ResolveTitlesOptions = typeof onProgressOrOpts === "function"
    ? { onProgress: onProgressOrOpts }
    : (onProgressOrOpts ?? {})

  const pending = movies.filter((m) => m.status === "pending")
  if (!pending.length) return

  const llmOpts: LlmCallOptions = { autoRetry: config.llmAutoRetry === "on", signal: opts.signal, onRetry: opts.onRetry }

  try {
    const results: any[] = []
    // chunks of 10 movies to stay within token limits
    const chunkSize = 10
    for (let i = 0; i < pending.length; i += chunkSize) {
      const chunk = pending.slice(i, i + chunkSize)
      results.push(...(await resolveChunk(chunk, config, llmOpts)))
      opts.onProgress?.(Math.min(i + chunk.length, pending.length), pending.length)
    }

    for (const res of results) {
      const movie = pending.find((m) => m.originalName === res?.original)
      if (movie) {
        // Jellyfin-safe title (illegal characters removed, ":" -> " - ")
        movie.resolvedTitle = sanitizeTitle(String(res.title ?? ""))
        movie.resolvedYear = String(res.year ?? "").trim()
        movie.status = "title-resolved"
      }
    }

    for (const m of pending) {
      if (m.status === "pending") {
        m.status = "error"
        m.error = "Not found in LLM response"
      }
    }
  } catch (err) {
    logError(err, "LLM Title Resolution")
    for (const m of pending) {
      m.error = err instanceof Error ? err.message : String(err)
      m.status = "error"
    }
    throw err
  }
}
