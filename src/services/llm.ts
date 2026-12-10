import type { AppConfig, LlmProvider } from "../types"

/**
 * Provider-neutral LLM client.
 *
 * - json mode:   ask the provider for strict JSON output where supported
 * - webSearch:   let the model research online (Gemini: Google Search grounding,
 *                Groq: browser_search on gpt-oss models, Perplexity: always online).
 *                Ollama has no built-in search; the call still works, but without research.
 *
 * With web search, strict JSON modes are not used (several providers reject or truncate
 * that combination); the JSON is extracted from the text answer instead and, if that
 * fails, repaired by a second call without tools.
 */

export interface LlmRequest {
  prompt: string
  json?: boolean
  webSearch?: boolean
  provider?: LlmProvider
  temperature?: number
}

export interface LlmCallOptions {
  autoRetry?: boolean
  signal?: AbortSignal
  onRetry?: (secondsLeft: number, attempt: number) => void
}

export const SEARCH_CAPABLE: Record<LlmProvider, boolean> = {
  gemini: true,
  groq: true,
  perplexity: true,
  ollama: false,
}

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
const PERPLEXITY_URL = "https://api.perplexity.ai/chat/completions"
const geminiUrl = (model: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || "gemini-3.6-flash")}:generateContent`

async function callGemini(req: LlmRequest, config: AppConfig): Promise<string> {
  if (!config.geminiApiKey) throw new Error("Gemini API Key missing")
  const generationConfig: any = { temperature: req.temperature ?? 0.1, maxOutputTokens: 8192 }
  if (req.json && !req.webSearch) generationConfig.responseMimeType = "application/json"
  const body: any = { contents: [{ parts: [{ text: req.prompt }] }], generationConfig }
  if (req.webSearch) body.tools = [{ google_search: {} }]
  const res = await fetch(`${geminiUrl(config.geminiModel)}?key=${config.geminiApiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const data = (await res.json()) as any
  const parts: any[] = data.candidates?.[0]?.content?.parts || []
  // grounded answers can come in several parts; thoughts are skipped
  return parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("").trim()
}

async function callOpenAiCompatible(
  url: string, apiKey: string, model: string, req: LlmRequest, extra: Record<string, any> = {}
): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: req.prompt }],
      temperature: req.temperature ?? 0.1,
      ...extra,
    }),
  })
  if (!res.ok) throw new Error(`${url.includes("groq") ? "Groq" : "Perplexity"} API ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const data = (await res.json()) as any
  return String(data.choices?.[0]?.message?.content ?? "").trim()
}

async function callGroq(req: LlmRequest, config: AppConfig): Promise<string> {
  if (!config.groqApiKey) throw new Error("Groq API Key missing")
  const extra: Record<string, any> = {}
  if (req.webSearch) {
    extra.tools = [{ type: "browser_search" }]
    extra.tool_choice = "required"
  } else if (req.json) {
    extra.response_format = { type: "json_object" }
  }
  return callOpenAiCompatible(GROQ_URL, config.groqApiKey, config.groqModel || "openai/gpt-oss-120b", req, extra)
}

async function callPerplexity(req: LlmRequest, config: AppConfig): Promise<string> {
  if (!config.perplexityApiKey) throw new Error("Perplexity API Key missing")
  return callOpenAiCompatible(PERPLEXITY_URL, config.perplexityApiKey, config.perplexityModel || "sonar-pro", req)
}

async function callOllama(req: LlmRequest, config: AppConfig): Promise<string> {
  const res = await fetch(`${config.ollamaBaseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.ollamaModel,
      prompt: req.prompt,
      stream: false,
      ...(req.json ? { format: "json" } : {}),
      options: { temperature: req.temperature ?? 0.1 },
    }),
  })
  if (!res.ok) throw new Error(`Ollama API ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const data = (await res.json()) as any
  return String(data.response ?? "").trim()
}

async function dispatch(req: LlmRequest, config: AppConfig): Promise<string> {
  const provider = req.provider || config.llmProvider
  switch (provider) {
    case "gemini": return callGemini(req, config)
    case "groq": return callGroq(req, config)
    case "perplexity": return callPerplexity(req, config)
    case "ollama": return callOllama(req, config)
    default: throw new Error(`Unknown AI provider: ${provider}`)
  }
}

// ── Retry helpers ────────────────────────────────────────────────────────────

export const RETRY_INTERVAL_MS = 2 * 60 * 1000 // 2 minutes

/** Returns true for server/network errors worth retrying. */
export function isTransient(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /\b(5\d{2}|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed)/i.test(msg)
}

/** Waits `ms`, resolves early with false if the signal aborts. */
export function waitOrAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return }
    const timer = setTimeout(() => { cleanup(); resolve(true) }, ms)
    function cleanup() { signal?.removeEventListener("abort", onAbort) }
    function onAbort() { clearTimeout(timer); cleanup(); resolve(false) }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Calls the provider and returns the raw text answer (retrying transient errors if enabled). */
export async function callLlm(req: LlmRequest, config: AppConfig, opts: LlmCallOptions = {}): Promise<string> {
  let attempt = 0
  while (true) {
    attempt++
    try {
      return await dispatch(req, config)
    } catch (err) {
      if (!opts.autoRetry || !isTransient(err)) throw err
      const totalSecs = RETRY_INTERVAL_MS / 1000
      for (let s = totalSecs; s > 0; s--) {
        if (opts.signal?.aborted) throw new Error("Aborted by user")
        opts.onRetry?.(s, attempt)
        if (!(await waitOrAbort(1000, opts.signal))) throw new Error("Aborted by user")
      }
    }
  }
}

// ── JSON extraction ──────────────────────────────────────────────────────────

/**
 * Extracts the first complete JSON value (object or array) from a model answer.
 * Handles ```json fences, leading prose and trailing citations like "[1]".
 * Throws with a short snippet if nothing parseable is found.
 */
export function extractJson(text: string): any {
  const raw = (text || "").trim()
  try { return JSON.parse(raw) } catch {}

  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) {
    try { return JSON.parse(fence[1].trim()) } catch {}
  }

  // scan for balanced {...} / [...] blocks; the largest valid one wins
  // (grounded answers often contain citation markers like "[1]")
  let best: { len: number; value: any } | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== "{" && ch !== "[") continue
    const end = matchBracket(raw, i)
    if (end < 0) continue
    const len = end - i + 1
    if (best && len <= best.len) continue
    try {
      best = { len, value: JSON.parse(raw.slice(i, end + 1)) }
      i = end // nested blocks are smaller anyway
    } catch {}
  }
  if (best) return best.value
  const snippet = raw.substring(0, 150) + (raw.length > 150 ? "..." : "")
  throw new Error(`JSON Parse Error: no valid JSON in AI answer (Raw Response: ${snippet})`)
}

function matchBracket(s: string, start: number): number {
  const open = s[start]
  const close = open === "{" ? "}" : "]"
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === open) depth++
    else if (c === close) { depth--; if (depth === 0) return i }
  }
  return -1
}

/** If the provider wrapped an array in an object ({ "movies": [...] }), returns the array. */
export function unwrapArray(parsed: any, singleKeys: string[] = []): any[] {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === "object") {
    const key = Object.keys(parsed).find((k) => Array.isArray(parsed[k]))
    if (key) return parsed[key]
    if (singleKeys.length && singleKeys.every((k) => k in parsed)) return [parsed]
  }
  return []
}

/**
 * Asks for JSON. With web search the text answer is parsed leniently; if it still
 * is not valid JSON, a second call WITHOUT tools converts the answer into clean JSON.
 */
export async function callLlmJson(req: LlmRequest, config: AppConfig, opts: LlmCallOptions = {}): Promise<any> {
  const text = await callLlm({ ...req, json: true }, config, opts)
  try {
    return extractJson(text)
  } catch (err) {
    if (!req.webSearch || !text) throw err
    const repaired = await callLlm({
      provider: req.provider,
      json: true,
      prompt: `Wandle die folgende Antwort in gültiges JSON um. Gib ausschließlich das JSON aus, ohne Erklärungen.\n\n${text}`,
    }, config, opts)
    return extractJson(repaired)
  }
}
