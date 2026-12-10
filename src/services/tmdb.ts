/**
 * Shared TMDB client (movies and TV).
 *
 * NOTE (TMDB API terms): TMDB data is only used for IDs, artwork, verification and NFO
 * metadata. It must never be passed to the LLM prompts.
 */

export const TMDB_API = "https://api.themoviedb.org/3"
export const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/original"
export const TMDB_ATTRIBUTION = "This product uses the TMDB API but is not endorsed or certified by TMDB."

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** TMDB v4 "API Read Access Token" is a JWT (starts with eyJ); v3 keys are short hex strings. */
export function isBearer(key: string): boolean {
  return key.startsWith("eyJ")
}

export async function tmdbGet(path: string, params: Record<string, string>, apiKey: string, retries = 2): Promise<any> {
  const url = new URL(TMDB_API + path)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const headers: Record<string, string> = { Accept: "application/json" }
  if (isBearer(apiKey)) headers["Authorization"] = `Bearer ${apiKey}`
  else url.searchParams.set("api_key", apiKey)

  const res = await fetch(url.toString(), { headers })
  if (res.status === 429 && retries > 0) {
    const wait = Math.min(Number(res.headers.get("retry-after") || "1") || 1, 10)
    await sleep(wait * 1000)
    return tmdbGet(path, params, apiKey, retries - 1)
  }
  if (res.status === 401) throw new Error("TMDB API key rejected (401)")
  if (!res.ok) throw new Error(`TMDB API ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

/** Accent/case/punctuation-insensitive form for title comparison. */
export function fold(s: string): string {
  return (s || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
}

export function yearOf(date?: string): string {
  return (date || "").slice(0, 4)
}

/** "de" -> "de-DE", "en" -> "en-US", "de-AT" stays. */
export function tmdbLanguage(lang: string): string {
  const l = (lang || "de").trim()
  if (l.includes("-")) return l
  const region: Record<string, string> = { de: "DE", en: "US", fr: "FR", es: "ES", it: "IT", nl: "NL", ja: "JP" }
  return `${l.toLowerCase()}-${region[l.toLowerCase()] || l.toUpperCase()}`
}
