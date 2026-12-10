import type { ModeId } from "../types"
import type { Mode } from "./mode"
import { createDiscMode } from "./disc"
import { createMoviesMode } from "./movies"
import { createPlaceholderMode } from "./placeholder"
import { createTvMode } from "./tv"

export function createModes(): Record<ModeId, Mode> {
  return {
    movies: createMoviesMode(),
    disc: createDiscMode(),
    tv: createTvMode(),
    music: createPlaceholderMode("music", "Music (experimental)", "music", "The music pipeline is not available yet."),
  }
}
