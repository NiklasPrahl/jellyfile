
```text
      ██╗███████╗██╗     ██╗   ██╗   ██╗███████╗██╗██╗     ███████╗
      ██║██╔════╝██║     ██║   ╚██╗ ██╔╝██╔════╝██║██║     ██╔════╝
      ██║█████╗  ██║     ██║    ╚████╔╝ █████╗  ██║██║     █████╗  
██╗   ██║██╔══╝  ██║     ██║     ╚██╔╝  ██╔══╝  ██║██║     ██╔══╝  
╚██████╔╝███████╗███████╗███████╗ ██║   ██║     ██║███████╗███████╗
 ╚═════╝ ╚══════╝╚══════╝╚══════╝ ╚═╝   ╚═╝     ╚═╝╚══════╝╚══════╝
```

# Jellyfile

> DISCLAIMER: The programm is currently in an experimental stage and should therfore be used with caution. Keep a backup of your files before each run and verify outputs!

A TUI pipeline that turns ripped discs and loose files into a library that works with **Jellyfin** (and Plex): movies, TV episodes and (experimentally) music.

---

## Modes

On start Jellyfile shows a mode menu (arrows + Enter, or the number keys):

| # | Group | Mode | What it does |
|---|-------|------|--------------|
| 1 | Movies | **Movie folder** | Scan ripped movies / MP4s → AI titles → review → HandBrake, subtitles, artwork, NFO |
| 2 | Movies | **Disc ripping** | ARM-style: insert discs one after another, pick MakeMKV titles (good defaults), rip with all languages |
| 3 | TV Shows | **TV episodes** | MediaInfo + AI with web search identify which file is which episode → `Show (Year)/Season 01/…` |
| 4 | Music | **Music (experimental)** | Read tags, fill gaps, copy into `Artist/Album (Year)/` |

`S` opens the settings (jumping to the group of the current mode), `Esc` goes back, `Q` quits (asks first while something is running).

---

## Features (movies)
- **Automated Scanning**: Detects and scans movie disc directories as well as pre-converted MP4 files.
- **Smart MP4 Handling**: Pre-converted MP4 input files skip HandBrake re-encoding while still performing organization, naming, artwork, subtitles, and NFO generation.
- **AI-Powered Metadata**: Uses Gemini, Groq, or Ollama to resolve titles and release years automatically.
- **HandBrake Integration**: Fully automated conversion pipeline for DVD, Blu-ray, and 4K media.
- **Subtitle Support**: Automated subtitle extraction and OpenSubtitles integration.
- **Jellyfin-ready Naming**: One folder per movie, versions told apart by a tag, subtitles that match the video names (see below).
- **Moves, never duplicates**: Processed source files leave the input folder (passthrough MKV, MP4 sources and converted ones alike), so a second run never processes a movie twice. Nothing in the library is overwritten.
- **Artwork**: Downloads posters, backdrops, logos, and landscapes from TMDB in original quality (`poster.<ext>`, `backdrop.<ext>`, `logo.<ext>`, `landscape.<ext>`). Backdrops prioritize textless images ("No Language"). Optional [fanart.tv](https://fanart.tv) integration fills in textless backdrops, landscapes, and anything TMDB lacks. Existing images are never overwritten.
- **Jellyfin NFO Generation**: Creates compliant `movie.nfo` files with title locking (`<lockedfields>Name</lockedfields>`) when custom titles are set, while keeping `<lockdata>false</lockdata>` and omitting image tags so Jellyfin can still scrape additional online metadata and images.
- **Customizable Organization**: Define your own folder and file naming structures.

---

## Setup Instructions

### Prerequisites
- [Bun](https://bun.sh/) (required for runtime)
- HandBrakeCLI, mkvmerge, and mkvextract installed on your system.

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/yourusername/jellyfile.git
   cd jellyfile
   ```

2. **Install dependencies:**
   ```bash
   bun install
   ```

3. **Run the application:**
   ```bash
   bun run src/index.tsx
   ```
   *The application will automatically initialize a `config.json` file on the first run. You can manage all your settings, including API keys and paths, via the in-app Settings menu (press `S`).*

4. **(Optional) Tests** (network is mocked; ffmpeg/mkvmerge are used if installed, MakeMKV is faked):
   ```bash
   bun run test
   ```
   Runs `selftest` (movies), `tvtest`, `disctest`, `musictest`, `uitest` (drives the real TUI) and the type check.

### Optional tools per mode
- **TV episodes**: `ffprobe` (ffmpeg) or `mediainfo` for runtimes, audio/subtitle languages and chapters. `mkvmerge` is used as a fallback.
- **Disc ripping**: [MakeMKV](https://www.makemkv.com/) with its command line tool `makemkvcon` (on macOS `/Applications/MakeMKV.app/Contents/MacOS/makemkvcon`; set the path in Settings › Tool Paths if it is not in `PATH`).
- **Music**: `ffprobe` to read tags.

---

## Usage

- **Navigation**: Up/Down arrow keys, `Enter` to start scans or proceed, `Esc` to go back.
- **Settings**: Press `S` to access the settings panel.
- **Quit**: Press `Q` (asks for confirmation while a task is running).
- Every screen shows its keys in the top-right corner.

---

## Naming scheme (Jellyfin)

```
Der Pate (1972)/
  Der Pate (1972) - [Blu-ray].mkv
  Der Pate (1972) - [Blu-ray-MP4].mp4
  Der Pate (1972) - [Blu-ray].de.srt
  Der Pate (1972) - [Blu-ray].en.srt
  Der Pate (1972) - [Blu-ray-MP4].de.srt     <- copy, so Jellyfin finds it for the MP4, too
  Der Pate (1972) - [Blu-ray-MP4].en.srt
  poster.jpg
  backdrop.jpg
  logo.png
  landscape.jpg
  movie.nfo
```

- The tag is the media format: `DVD`, `Blu-ray`, `Blu-ray-4K`. **MP4 files always get `-MP4`** (`[Blu-ray-4K-MP4]`) so the versions can be told apart in Jellyfin.
- **Pre-converted MP4 files**: If you drop existing MP4 files into the input directory, Jellyfin recognizes them without re-encoding, organizes them into movie folders, and downloads subtitles, artwork, and NFO metadata.
- Every video file starts exactly with the folder name (including year and optional `{tmdb-ID}`), as Jellyfin requires for multiple versions.
- Characters that are illegal on SMB/Windows/Jellyfin (`< > : " / \ | ? *`) are removed; a colon becomes ` - `. Names are Unicode-normalized (NFC).
- Subtitles are named like the video plus language (`.de.srt`, `.en.srt`). For movies with both MKV and MP4 they are written under both names.
- Optionally the TMDB ID is added: `Der Pate (1972) {tmdb-238}` (Settings: "TMDB ID in names", default `off`).

## Customization

The application allows full control over your media organization patterns via the **Settings** menu:

- **Folder Pattern**: e.g., `{title} ({year})`
- **File Pattern**: e.g., `{title} ({year}) - [{format}]`

Supported tags: `{title}`, `{year}`, `{format}` (the tag incl. `-MP4` for MP4 files), `{tmdb}` (`{tmdb-ID}` or empty).

Keep the file pattern starting with the same text as the folder pattern; otherwise Jellyfin cannot group versions of one movie.

---

## Artwork & NFO Metadata (TMDB / fanart.tv)

1. Create a free account at [themoviedb.org](https://www.themoviedb.org/) and request an API key (Settings > API). Both the v3 API key and the v4 "API Read Access Token" work.
2. Enter it in **Settings > Artwork (TMDB / fanart.tv) > TMDB API Key** (or set `TMDB_API_KEY`).
3. *(Optional)* Get a free personal API key at [fanart.tv](https://fanart.tv/get-an-api-key/) and enter it under **fanart.tv API Key** (or set `FANART_API_KEY`). fanart.tv is only contacted when it can add something (see below).
4. In the review step a column shows which TMDB movie was matched. If it is wrong, edit title/year (`T` / `Y`); the match is refreshed automatically.
5. During processing, artwork is saved next to the movie in original quality:
   - **Posters**: `poster.<ext>` according to language preference (`Poster Langs`, default `de,en,null`).
   - **Backdrops**: `backdrop.<ext>` — textless backdrops are prioritized to ensure clean backgrounds without burned-in text. Order: TMDB textless → fanart.tv background (textless preferred) → TMDB backdrop with text.
   - **Logos**: `logo.<ext>` (clearlogo). Order: TMDB by language → fanart.tv HD logo → fanart.tv logo.
   - **Landscapes**: `landscape.<ext>` (Jellyfin "Thumb", a 16:9 title card used e.g. in *Continue Watching*). Order: fanart.tv thumb → TMDB backdrop with text. Skipped if it would be the same image as the backdrop.
   - **Posters** fall back to fanart.tv if TMDB has none.
   - Existing artwork is never overwritten.
6. **Jellyfin NFO generation (`movie.nfo`)**:
   - Generates compliant XML metadata with `<lockdata>false</lockdata>` so Jellyfin can fetch further online metadata, backdrops, and logos.
   - If an edited/custom title is set, only the title is locked: `<lockedfields>Name</lockedfields>`.
   - No forced image path tags (`<art>`, `<thumb>`, `<fanart>`, `<poster>`) are written into the NFO, ensuring Jellyfin's online scrapers and local images coexist smoothly.
   - Existing NFO files are updated non-destructively: third-party tags are retained, global locks (`lockdata=true`) are cleared, and only the title lock is maintained.

Without a TMDB key nothing changes: artwork and rich TMDB NFO fields are skipped.

TMDB data is only used for IDs, artwork, and NFO metadata, and is never sent to the LLM.

---

## TV episodes

Rips of TV discs usually have useless names (`title_t03.mkv`) and are often not in order. Jellyfile reads each file with MediaInfo/ffprobe (runtime, chapters, resolution, audio and subtitle languages, container title) and gives that – together with folder/file names and your optional hints – to an AI **with web search**, which looks up episode lists and runtimes and decides which file is which episode. Play-all titles, duplicates and extras are marked as *skip*.

1. **Start**: TV input/output directory, optional hints (show, season, year – only for this session). `START SCAN`.
2. **Scan**: table with runtime, resolution, chapters, languages. `Enter` asks the AI, `M` skips the AI (manual).
3. **Review**: `E` set the episode (`S01E03`, `1x03`, `3`, double episodes `S01E03-E04`), `+`/`-` shift, `T` title, `X` skip, `F` format, `M` conversion, `N`/`Y` show name/year, `A` ask the AI again, `V` re-check TMDB. With a TMDB key every episode is checked against TMDB (exists? runtime plausible?) and the German TMDB title is used. Duplicate episode numbers block processing.
4. **Process**: optional HandBrake, subtitles (embedded text tracks + OpenSubtitles by episode), move into the season folder, episode NFO + thumbnail, then show artwork, `tvshow.nfo` and season posters. Source files are moved out of the input folder (so the next run does not process them again); nothing is overwritten – if a different file already sits at the target, the source stays and the episode is marked as an error.

```
Breaking Bad (2008)/
  tvshow.nfo  poster.jpg  backdrop.jpg  logo.png
  Season 01/
    poster.jpg
    Breaking Bad (2008) S01E01 - Der Einstieg - [Blu-ray].mkv
    Breaking Bad (2008) S01E01 - Der Einstieg - [Blu-ray].nfo
    Breaking Bad (2008) S01E01 - Der Einstieg - [Blu-ray]-thumb.jpg
    Breaking Bad (2008) S01E01 - Der Einstieg - [Blu-ray].de.srt
  Season 00/                         <- specials
```

**AI providers** (Settings › AI Services): `gemini` (Google Search grounding, recommended), `groq` (gpt-oss with browser search), `perplexity` (`sonar-pro`, always searches) and `ollama` (local, **no** web search – works only with good file names/hints). The TV provider can differ from the movie provider (`AI Provider (TV)`). The default conversion for TV is `mkv_only`, because Jellyfin handles multiple versions of an episode poorly.

---

## Disc ripping (MakeMKV)

Modelled on the [Automatic Ripping Machine](https://github.com/automatic-ripping-machine/automatic-ripping-machine), but interactive:

1. **Insert**: drives are polled every few seconds; the disc name appears as soon as a disc is in. `K` switches between movie and TV disc, `Enter` reads the disc.
2. **Select**: all titles with runtime, size, chapters, audio and subtitle languages and source playlist. The default selection is
   - **Movie**: the longest title **with audio in your metadata language** (German by default) – so the English-only extended cut or a fake playlist is not picked by accident.
   - **TV**: every title of episode length (`TV episode min/max`), without play-all titles and without duplicates.
   `Space` toggles titles, `Enter` rips.
3. **Rip**: progress per title; afterwards each MKV is checked with mkvmerge (were all audio/subtitle tracks kept?), and the disc is ejected. Insert the next disc and press `Enter`.

Movie rips go to the movie input directory, TV rips to `<TV input>/<disc name>/`. `P` hands the rips straight to the Movie or TV mode.

**All languages and subtitles in one MKV**: what `makemkvcon` keeps is controlled by MakeMKV's *default selection rule*. If yours does not keep everything, Jellyfile shows a warning on the drive screen; `A` (then `Y`) sets the rule to `+sel:all,-sel:mvcvideo` in MakeMKV's `settings.conf` (a backup `settings.conf.jellyfile-backup` is kept). You can also do this yourself in MakeMKV › Preferences › Language › *Default selection rule*.

Note: `--minlength` (`Min title length`) changes MakeMKV's title numbering, so the same value is used for reading and ripping.

---

## Music (experimental)

Reads the tags of all audio files (FLAC, MP3, M4A, OGG, Opus, WAV, …), fills gaps from folder and file names (`Artist - Album (Year)/CD2/03 - Title.flac`) and copies everything into the Jellyfin music layout:

```
Daft Punk/
  Discovery (2001)/
    cover.jpg
    01 - One More Time.flac
    02 - Aerodynamic.flac
Various Artists/
  Mixtape/
    1-01 - Song.mp3            <- multi-disc albums get a disc prefix
```

In the review `T` title and `N` track number apply to one track, `A` album, `B` album artist and `Y` year to the whole album. Files are only copied – tags are not written yet, and existing files are never overwritten. This mode is a first exploration and will change.

---

## Settings overview

| Group | Notable settings |
|-------|------------------|
| Movies | input/output directory, folder/file pattern, conversion mode, TMDB ID in names |
| TV Shows | input/output directory, show/season/episode patterns (`{show} {year} {season} {episode} {title} {format}`), conversion mode, prefer TMDB titles |
| Disc Ripping | default disc type, min title length, episode min/max length, eject after ripping, optional MakeMKV profile |
| Music | input/output directory, album folder and track file pattern |
| AI | provider for movies and for TV, models, API keys, auto-retry |
| Metadata | TMDB/fanart.tv keys, metadata language, poster languages |
| Subtitles | languages, OpenSubtitles credentials |
| HandBrake / Tool Paths | presets, paths to HandBrakeCLI, mkvmerge, mkvextract, makemkvcon, mediainfo, ffprobe |

The config file is `config.json` in the working directory (`JELLYFILE_CONFIG` overrides the path). It contains your API keys – do not commit it.

---

**Attribution:** This product uses the TMDB API but is not endorsed or certified by TMDB. ([TMDB](https://www.themoviedb.org/))
