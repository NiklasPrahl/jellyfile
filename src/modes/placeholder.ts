import type { ModeId } from "../types"
import type { Mode } from "./mode"
import { C } from "../ui/theme"
import { centered, spacer } from "../ui/kit"

/** Temporary mode used while a pipeline is not implemented yet. */
export function createPlaceholderMode(id: ModeId, subtitle: string, settingsGroup: string, text: string): Mode {
  return {
    id, subtitle, settingsGroup, steps: [],
    currentStep: () => "init",
    doneSteps: () => [],
    enter() {},
    render: (ctx) => [spacer(2), centered(text, C.dim, false, ctx.width), spacer(1), centered("Press ESC to return to the menu.", C.accent, false, ctx.width)],
    key: () => false,
  }
}
