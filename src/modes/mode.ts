import type { AppConfig, ModeId } from "../types"
import type { Node } from "../ui/kit"

/** A normalized key press. `name` is lowercased ("return", "escape", "up", "a", ...). */
export interface Key {
  name: string
  /** raw character (case preserved) for text input */
  sequence: string
  ctrl: boolean
  shift: boolean
}

export interface Step {
  id: string
  label: string
  icon: string
}

/** What the app shell offers to a mode. */
export interface Ctx {
  readonly config: AppConfig
  saveConfig(): void
  render(): void
  setStatus(s: string): void
  setError(s: string): void
  /** usable width of the panel content in cells */
  readonly width: number
  /** usable rows of the panel content (without the status line) */
  readonly rows: number
  readonly busy: boolean
  /**
   * Starts the shared single-line text editor. While editing, `editValue(id)` returns the
   * current buffer. Enter calls `commit` (errors are shown), Esc cancels.
   */
  startEdit(id: string, initial: string, commit: (value: string) => void | Promise<void>): void
  editValue(id: string): string | null
  /**
   * Runs a long task. While it runs, only Q (twice, to quit) and the mode's busyKey reach
   * the app. Errors are shown in the status line and logged.
   */
  runBusy(label: string, fn: () => Promise<void>): Promise<void>
  goHome(): void
  openMode(id: ModeId, opts?: Record<string, unknown>): void
}

export interface Mode {
  id: ModeId
  /** shown under the banner while the mode is active */
  subtitle: string
  /** settings group opened with S from inside this mode */
  settingsGroup: string
  steps: Step[]
  /** id of the current step; a step id not in `steps` (e.g. "init") hides the highlight */
  currentStep(): string
  /** steps shown as completed (green) */
  doneSteps(): string[]
  enter(ctx: Ctx, opts?: Record<string, unknown>): void
  /** called when the user leaves to the menu or quits: stop timers, keep state */
  leave?(): void
  render(ctx: Ctx): Node[]
  /**
   * Handles a key. Return false if not handled: an unhandled Esc returns to the mode menu.
   */
  key(k: Key, ctx: Ctx): boolean | Promise<boolean>
  /** keys accepted while busy (e.g. Esc = cancel) */
  busyKey?(k: Key, ctx: Ctx): boolean
  /** called on quit while busy: kill child processes */
  abort?(): void
}
