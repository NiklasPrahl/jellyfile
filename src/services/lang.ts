/**
 * Language code helpers. Tools report languages differently:
 * MakeMKV / mkvmerge use ISO 639-2 ("ger", "deu", "eng"), MediaInfo and
 * ffprobe mix 639-1 and 639-2, Jellyfin subtitle files use 639-1 ("de", "en").
 */

const TO_ISO1: Record<string, string> = {
  ger: "de", deu: "de", de: "de", german: "de", deutsch: "de",
  eng: "en", en: "en", english: "en", englisch: "en",
  fre: "fr", fra: "fr", fr: "fr", french: "fr", französisch: "fr",
  spa: "es", es: "es", spanish: "es", spanisch: "es",
  ita: "it", it: "it", italian: "it", italienisch: "it",
  dut: "nl", nld: "nl", nl: "nl", dutch: "nl",
  jpn: "ja", ja: "ja", japanese: "ja",
  por: "pt", pt: "pt", portuguese: "pt",
  pol: "pl", pl: "pl", polish: "pl",
  tur: "tr", tr: "tr", turkish: "tr",
  rus: "ru", ru: "ru", russian: "ru",
  cze: "cs", ces: "cs", cs: "cs", czech: "cs",
  dan: "da", da: "da", danish: "da",
  swe: "sv", sv: "sv", swedish: "sv",
  nor: "no", nob: "no", no: "no", norwegian: "no",
  fin: "fi", fi: "fi", finnish: "fi",
  hun: "hu", hu: "hu", hungarian: "hu",
  chi: "zh", zho: "zh", zh: "zh", chinese: "zh",
  kor: "ko", ko: "ko", korean: "ko",
}

/** Normalizes any language code/name to ISO 639-1 ("deu" -> "de"). Unknown codes are returned lowercased. */
export function toIso1(code: string | undefined | null): string {
  const c = (code || "").trim().toLowerCase()
  if (!c || c === "und" || c === "zxx" || c === "mis") return ""
  return TO_ISO1[c] ?? c
}

/** "de,en" -> ["de","en"]; falls back to the given default. */
export function parseLangList(raw: string | undefined, fallback: string[] = ["de", "en"]): string[] {
  const list = (raw || "").split(/[,\s]+/).map((s) => toIso1(s)).filter(Boolean)
  return list.length ? Array.from(new Set(list)) : fallback
}

/** Distinct ISO 639-1 codes of a list, order kept ("deu","eng","ger" -> ["de","en"]). */
export function uniqueLangs(codes: (string | undefined)[]): string[] {
  const out: string[] = []
  for (const c of codes) {
    const l = toIso1(c)
    if (l && !out.includes(l)) out.push(l)
  }
  return out
}
