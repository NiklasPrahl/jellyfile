import { createCliRenderer } from "@opentui/core"
import { loadConfig } from "./config"
import { createApp } from "./app"
import { createModes } from "./modes"

const renderer = await createCliRenderer({
  exitOnCtrlC: true,
  consoleMode: "disabled",
})

const app = createApp(renderer, {
  config: loadConfig(),
  modes: createModes(),
  onQuit: () => {
    renderer.destroy()
    process.stdout.write("\x1b[?2004l\n")
    process.exit(0)
  },
})

renderer.keyInput.on("keypress", (event) => { void app.handleKey(event) })
renderer.keyInput.on("paste", (event) => { app.handlePaste(new TextDecoder().decode(event.bytes)) })
renderer.on("resize", () => app.render())

app.render()

// Ctrl+C or a crash must not leave HandBrake/MakeMKV running in the background
process.on("exit", () => app.abortAll())
