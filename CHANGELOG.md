# Changelog

## 0.2.0

### New
- **Mode menu** on startup: Movies, TV shows, Disc ripping, Music (experimental). Settings are grouped per mode.
- **TV show mode**: scans episode files (disc folders, natural order), reads MediaInfo, and identifies episodes with an AI that searches the web; review and correct season/episode, then season folders, extracted subtitles, episode NFOs, thumbnails and show artwork.
- **Disc ripping mode** (ARM-style, via MakeMKV): detects the drive within seconds on macOS, lists the disc's titles, preselects the main title with German audio (movies) or all episodes (TV), and rips into one MKV per title with **all** audio and subtitle tracks. The rip is checked with mkvmerge, the disc is ejected, and the rips go straight into the movie or TV pipeline.
- **Music mode (experimental)**: reads tags, fills gaps from folder/file names, and copies into `Artist/Album (Year)/`.

### Changed
- Processed source files are **moved** out of the input folder instead of copied, so a second run never processes a movie or episode twice. Nothing in the library is overwritten; a leftover source whose identical file is already in the library is removed.

### Fixed
- Clear error when macOS keeps HandBrake from reading its GUI presets (custom presets "not found").
- Clear error when MakeMKV's evaluation period has expired.
- MakeMKV's empty "forced only" subtitle variants no longer count as missing tracks.
- Only an explicit MakeMKV selection rule that drops tracks triggers a warning.

Tested with a real Blu-ray (The Hunt for Red October): main title with 7 audio and 21 subtitle tracks ripped, checked and organized.

## 0.1.0

- Movie pipeline: scan, review, HandBrake conversion, subtitles, TMDB artwork and NFOs, Jellyfin naming.
