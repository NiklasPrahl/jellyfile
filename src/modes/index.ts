import type { ModeId } from "../types"
import type { Mode } from "./mode"
import { createMoviesMode } from "./movies"
import { createPlaceholderMode } from "./placeholder"

export function createModes(): Record<ModeId, Mode> {
  return {
    movies: createMoviesMode(),
    disc: createPlaceholderMode("disc", "Disc Ripping (MakeMKV)", "disc", "Disc ripping is not available yet."),
    tv: createPlaceholderMode("tv", "TV Show Pipeline", "tv", "The TV pipeline is not available yet."),
    music: createPlaceholderMode("music", "Music (experimental)", "music", "The music pipeline is not available yet."),
  }
}
