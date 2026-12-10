import { appendFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Central error log (pipeline_error.log in the working directory).
 * Lives in its own module so that services never have to import the pipeline
 * just to log (that used to create import cycles).
 */
export function logError(error: unknown, context: string): void {
  try {
    const logPath = join(process.cwd(), "pipeline_error.log")
    const timestamp = new Date().toISOString()
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack || "" : ""
    appendFileSync(logPath, `[${timestamp}] [${context}] ERROR: ${message}\n${stack}\n${"-".repeat(80)}\n`, "utf-8")
  } catch {
    // logging must never crash the app
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
