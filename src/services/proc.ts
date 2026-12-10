import { spawn, type ChildProcess } from "node:child_process"

export interface CmdResult {
  code: number | null
  stdout: string
  stderr: string
  /** set if the program could not be started (e.g. ENOENT) or timed out */
  error?: string
}

/**
 * Runs a command asynchronously (the TUI stays responsive) with a timeout.
 * Never throws: a missing program is reported via `error`.
 */
export function runCmd(cmd: string, args: string[], opts: { timeoutMs?: number; input?: string; onLine?: (line: string) => void; onSpawn?: (cp: ChildProcess) => void } = {}): Promise<CmdResult> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let lineBuf = ""
    let done = false
    let cp: ChildProcess
    const finish = (r: CmdResult) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    try {
      cp = spawn(cmd, args, { stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] })
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: "", error: e instanceof Error ? e.message : String(e) })
      return
    }
    opts.onSpawn?.(cp)
    if (opts.input !== undefined) {
      cp.stdin?.on("error", () => {})
      cp.stdin?.end(opts.input)
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try { cp.kill("SIGKILL") } catch {}
          finish({ code: null, stdout, stderr, error: `${cmd} timed out after ${Math.round(opts.timeoutMs! / 1000)}s` })
        }, opts.timeoutMs)
      : null
    cp.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString()
      stdout += text
      if (opts.onLine) {
        const lines = (lineBuf + text).split(/\r?\n|\r/)
        lineBuf = lines.pop() || ""
        for (const l of lines) if (l) opts.onLine(l)
      }
    })
    cp.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
    cp.on("error", (err) => finish({ code: null, stdout, stderr, error: err.message }))
    cp.on("close", (code) => {
      if (opts.onLine && lineBuf) opts.onLine(lineBuf)
      finish({ code, stdout, stderr })
    })
  })
}
