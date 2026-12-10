/**
 * A fake `makemkvcon` (shell script) for tests: answers `info disc:9999` with drive lines,
 * `info disc:N` with a robot-mode disc listing and `mkv disc:N <id> <dir>` with progress
 * lines plus a copy of a fixture MKV. Every call is appended to calls.log.
 *   FAKE_FAIL=1  → the rip fails without a file
 */
import { mkdirSync, writeFileSync, chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

const q = (s: string) => `"${s}"`
const sinfo = (t: number, s: number, type: "Video" | "Audio" | "Subtitles", lang = "", codec = "", layout = "") => {
  const code = type === "Video" ? 6201 : type === "Audio" ? 6202 : 6203
  const out = [`SINFO:${t},${s},1,${code},${q(type)}`]
  if (lang) out.push(`SINFO:${t},${s},3,0,${q(lang)}`, `SINFO:${t},${s},4,0,${q(lang === "deu" ? "Deutsch" : lang === "eng" ? "English" : lang)}`)
  if (codec) out.push(`SINFO:${t},${s},6,0,${q(codec)}`, `SINFO:${t},${s},7,0,${q(codec)}`)
  if (layout) out.push(`SINFO:${t},${s},40,0,${q(layout)}`)
  return out
}
const tinfo = (t: number, name: string, dur: string, chapters: number, bytes: number, source: string, seg: string) => [
  `TINFO:${t},2,0,${q(name)}`, `TINFO:${t},8,0,${q(String(chapters))}`, `TINFO:${t},9,0,${q(dur)}`,
  `TINFO:${t},10,0,${q((bytes / 1024 ** 3).toFixed(1) + " GB")}`, `TINFO:${t},11,0,${q(String(bytes))}`,
  `TINFO:${t},16,0,${q(source)}`, `TINFO:${t},26,0,${q(seg)}`, `TINFO:${t},27,0,${q(`title_t0${t}.mkv`)}`,
]

/** German Blu-ray: title 1 is a longer English-only cut – the default must still pick title 0. */
export const MOVIE_DISC = [
  'MSG:1005,0,1,"MakeMKV v1.18.1 darwin(arm64-release) started","%1 started","MakeMKV"',
  `CINFO:1,6209,${q("Blu-ray disc")}`, `CINFO:2,0,${q("Der Film: Extended")}`, `CINFO:32,0,${q("DER_FILM")}`,
  "TCOUNT:3",
  ...tinfo(0, "Der Film", "2:05:13", 24, 32_000_000_000, "00800.mpls", "1,2,3"),
  ...sinfo(0, 0, "Video", "", "Mpeg4"), ...sinfo(0, 1, "Audio", "deu", "DTS-HD MA", "5.1"), ...sinfo(0, 2, "Audio", "eng", "TrueHD", "7.1"),
  ...sinfo(0, 3, "Audio", "fra", "DD", "5.1"), ...sinfo(0, 4, "Audio", "spa", "DD", "5.1"),
  ...sinfo(0, 5, "Subtitles", "deu", "PGS"), ...sinfo(0, 6, "Subtitles", "eng", "PGS"), ...sinfo(0, 7, "Subtitles", "fra", "PGS"),
  ...tinfo(1, "Der Film", "2:10:00", 26, 33_000_000_000, "00801.mpls", "4,5,6"),
  ...sinfo(1, 0, "Video", "", "Mpeg4"), ...sinfo(1, 1, "Audio", "eng", "TrueHD", "7.1"), ...sinfo(1, 2, "Subtitles", "eng", "PGS"),
  ...tinfo(2, "Making of", "0:12:00", 3, 2_000_000_000, "00050.m2ts", "50"),
  ...sinfo(2, 0, "Video", "", "Mpeg4"), ...sinfo(2, 1, "Audio", "deu", "DD", "2.0"),
  'MSG:5011,0,0,"Operation successfully completed","Operation successfully completed"',
].join("\n")

/** TV DVD: play-all title, three episodes, one duplicate of episode 1. */
export const TV_DISC = [
  `CINFO:1,6206,${q("DVD disc")}`, `CINFO:2,0,${q("Better Call Saul: Season 2 Disc 1")}`,
  ...tinfo(0, "", "2:13:30", 18, 6_000_000_000, "1", "1"), ...sinfo(0, 0, "Audio", "deu", "AC3", "5.1"), ...sinfo(0, 1, "Audio", "eng", "AC3", "5.1"),
  ...tinfo(1, "", "0:44:10", 6, 2_000_000_000, "2", "2"), ...sinfo(1, 0, "Audio", "deu", "AC3", "5.1"), ...sinfo(1, 1, "Audio", "eng", "AC3", "5.1"),
  ...tinfo(2, "", "0:45:02", 6, 2_000_000_000, "3", "3"), ...sinfo(2, 0, "Audio", "deu", "AC3", "5.1"),
  ...tinfo(3, "", "0:44:18", 6, 2_000_000_000, "4", "4"), ...sinfo(3, 0, "Audio", "deu", "AC3", "5.1"),
  ...tinfo(4, "", "0:44:10", 6, 2_000_000_000, "5", "2"), ...sinfo(4, 0, "Audio", "deu", "AC3", "5.1"),
].join("\n")

export const DRIVES = [
  'DRV:0,2,999,1,"BD-RE HL-DT-ST BD-RE  WH16NS40 1.05","DER_FILM","/dev/rdisk4"',
  'DRV:1,256,999,0,"","",""',
].join("\n")

/** Makes a small MKV with German + English audio and a German SRT subtitle (needs ffmpeg). */
export function makeRipFixture(path: string): boolean {
  const r = spawnSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=black:s=64x36:d=1", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-i", path + ".srt",
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-t", "1", "-c:v", "libx264", "-c:a", "aac", "-c:s", "srt",
    "-metadata:s:a:0", "language=deu", "-metadata:s:a:1", "language=eng", "-metadata:s:s:0", "language=deu", path,
  ], { input: "" })
  return r.status === 0 && existsSync(path)
}

export function createFakeMakemkv(dir: string, disc: string = MOVIE_DISC): { bin: string; log: string; dir: string } {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "drives.txt"), DRIVES + "\n")
  writeFileSync(join(dir, "disc.txt"), disc + "\n")
  writeFileSync(join(dir, "rip.mkv.srt"), "1\n00:00:00,000 --> 00:00:00,900\nHallo Welt\n")
  if (!existsSync(join(dir, "rip.mkv")) && !makeRipFixture(join(dir, "rip.mkv"))) writeFileSync(join(dir, "rip.mkv"), "fake mkv")
  const log = join(dir, "calls.log")
  const bin = join(dir, "makemkvcon")
  writeFileSync(bin, `#!/bin/bash
D=${JSON.stringify(dir)}
echo "$@" >> "$D/calls.log"
cmd=""; for a in "$@"; do case "$a" in info|mkv) cmd=$a;; esac; done
if [ "$cmd" = info ]; then
  for a in "$@"; do [ "$a" = "disc:9999" ] && { cat "$D/drives.txt"; exit 0; }; done
  cat "$D/drives.txt" "$D/disc.txt"; exit 0
fi
out="\${@: -1}"; id="\${@: -2:1}"
echo 'PRGT:5018,0,"Saving all titles to MKV files"'
echo 'PRGC:5017,0,"Saving to MKV file"'
if [ -n "$FAKE_FAIL" ]; then echo 'MSG:2003,0,3,"Error reading sector 1234 – scratched disc?","x"'; exit 1; fi
for p in 0 16384 32768 49152 65536; do echo "PRGV:$p,$p,65536"; done
cp "$D/rip.mkv" "$out/title_t0$id.mkv"
echo 'MSG:5036,0,1,"Copy complete. 1 titles saved.","Copy complete. %1 titles saved.","1"'
`)
  chmodSync(bin, 0o755)
  return { bin, log, dir }
}

