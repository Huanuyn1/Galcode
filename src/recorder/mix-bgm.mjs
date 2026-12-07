import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { probeAudioChannels, probeMediaSeconds, runFfmpeg } from "./ffmpeg.mjs";

// BGM post-mix, restored from legacy/v0.1-gui:src/galcode.js mixBGM (~:2763).
// The recorded video track is silent by construction (frames only), so the
// soundtrack is rebuilt from the compiled story timeline: story.bgm[] entries
// carry startSec/endSec/volume/fadeIn/fadeOut/offsetSec and the audio files were
// copied into game/bgm/ at compile time. The mix is padded/trimmed to the EXACT
// probed video duration, then muxed with `-c:v copy -c:a aac`.
//
// Two different times, never conflated:
//   offsetSec  — where inside the SOURCE file playback begins (`atrim`)
//   startSec   — where on the FINISHED VIDEO it becomes audible (`adelay`)
// A track that should start at 20s on the video but read its source from 0s
// needs `atrim=0:..` plus `adelay=20000`, not `atrim=20:..`.

export function buildBgmMixPlan(entries, videoSec, { channels = 1 } = {}) {
  const filterParts = [];
  const inputFiles = [];
  const labels = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const start = Math.min(Math.max(0, Number(entry.startSec || 0)), videoSec);
    const end = Math.min(Number(entry.endSec ?? videoSec), videoSec);
    const dur = end - start;
    if (dur <= 0) continue;
    const offset = Math.max(0, Number(entry.offsetSec || 0));
    const vol = Number(entry.volume ?? 0.3);
    const fadeIn = Math.min(Math.max(0, Number(entry.fadeIn ?? 1)), dur);
    const fadeOut = Math.min(Math.max(0, Number(entry.fadeOut ?? 2)), dur);
    const fadeOutStart = Math.max(0, dur - fadeOut);
    const delayMs = Math.round(start * 1000);

    inputFiles.push(entry.src);
    const inputIndex = inputFiles.length; // 1-based; input 0 is the video
    const label = `bgm${i}`;
    labels.push(label);
    // Source window first, then gain/envelope, then place it on the timeline.
    // `all=1` applies the same delay to every channel of the source.
    filterParts.push(
      `[${inputIndex}:a]atrim=${offset}:${(offset + dur).toFixed(3)},asetpts=PTS-STARTPTS,` +
      `afade=t=in:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)},` +
      `volume=${vol},adelay=${delayMs}:all=1[${label}]`
    );
  }

  if (!labels.length) return null;

  const mixInputs = labels.map((label) => `[${label}]`).join("");
  const exact = videoSec.toFixed(3);
  // A silent base track of exactly videoSec anchors the mix. Without it,
  // `duration=longest` truncates the mix to a branch's own end once a track is
  // delayed with adelay (observed: a 12s film produced an 8.02s audio stream, so
  // the tail went silent). The base must come FIRST in the amix input list —
  // placing it last still yielded 8.02s on a real recording.
  //
  // The base must also carry the SAME channel layout as the soundtrack: amix
  // inserts a channel converter whenever the layouts differ, and that converter
  // rescales the material. A mono base against a stereo track summed the two
  // channels (+1.7 dB measured on s_Title.mp3); a stereo base against a mono
  // track upmixed it (-3.0 dB measured). Matching the probed layout leaves the
  // gain exactly at the compiled `volume`.
  const layout = Number(channels) >= 2 ? "stereo" : "mono";
  filterParts.push(`anullsrc=r=44100:cl=${layout},atrim=0:${exact},asetpts=PTS-STARTPTS[bgmbase]`);
  filterParts.push(
    `[bgmbase]${mixInputs}amix=inputs=${labels.length + 1}:duration=longest:normalize=0,` +
    `apad=whole_dur=${exact},atrim=0:${exact}[aout]`
  );
  return { inputFiles, filterComplex: filterParts.join(";"), trackCount: labels.length };
}

export async function mixBgm(projectDir, videoOut, {
  ffmpeg = "ffmpeg",
  ffprobe = "ffprobe",
  noBgm = false,
  log = () => {},
  warn = () => {}
} = {}) {
  if (noBgm) return { mixed: false, reason: "disabled" };
  const storyPath = path.join(projectDir, "story.json");
  if (!fssync.existsSync(storyPath)) return { mixed: false, reason: "no-story" };
  let story;
  try {
    story = JSON.parse(await fs.readFile(storyPath, "utf8"));
  } catch {
    return { mixed: false, reason: "no-story" };
  }
  if (!Array.isArray(story.bgm) || story.bgm.length === 0) return { mixed: false, reason: "no-bgm" };

  // Prefer paths recorded at compile time; fall back to game/bgm/<basename>.
  // Compile-time entries use project-relative references (game/bgm/x.mp3), so
  // resolve those against the project directory before checking existence.
  // Older compiles wrote an absolute host path into _copiedPath; resolve it
  // against the project dir first so a moved project still finds its track.
  const entries = [];
  for (const bgm of story.bgm) {
    const relative = bgm._copiedPath && !path.isAbsolute(bgm._copiedPath)
      ? path.resolve(projectDir, bgm._copiedPath)
      : "";
    const candidates = [
      relative,
      bgm._copiedPath,
      bgm.assetPath ? path.resolve(projectDir, bgm.assetPath) : "",
      bgm.assetPath,
      bgm.assetName ? path.join(projectDir, "game", "bgm", path.basename(String(bgm.assetName))) : ""
    ].filter(Boolean);
    const src = candidates.find((candidate) => fssync.existsSync(candidate));
    if (src) entries.push({ ...bgm, src });
  }
  if (!entries.length) return { mixed: false, reason: "no-bgm-files" };

  // Exact duration contract: probe the recorded video; the compiled timeline
  // total is the fallback when ffprobe is unavailable.
  const probed = await probeMediaSeconds(videoOut, ffprobe);
  const videoSec = probed || Number(story._totalDurationSec || story.durationSec || 60);
  // Match the anchor track to the soundtrack's layout (see buildBgmMixPlan).
  const channels = await probeAudioChannels(entries[0].src, ffprobe);
  const plan = buildBgmMixPlan(entries, videoSec, { channels });
  if (!plan) return { mixed: false, reason: "empty-plan" };

  const tmpOut = videoOut.replace(/\.mp4$/i, "") + ".bgm-tmp.mp4";
  const args = [
    "-y",
    "-i", videoOut,
    ...plan.inputFiles.flatMap((file) => ["-i", file]),
    "-filter_complex", plan.filterComplex,
    "-map", "0:v",
    "-map", "[aout]",
    "-c:v", "copy",
    "-c:a", "aac",
    tmpOut
  ];

  log(`Mixing BGM: ${plan.trackCount} track(s), padded/trimmed to ${videoSec.toFixed(2)}s`);
  try {
    await runFfmpeg(args, { ffmpeg, timeoutMs: Math.max(120000, videoSec * 4000) });
    await fs.rename(tmpOut, videoOut);
    log("BGM mix complete");
    return { mixed: true, tracks: plan.trackCount, durationSec: videoSec };
  } catch (error) {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
    warn(`BGM mix failed (video kept without audio): ${error.message}`);
    return { mixed: false, reason: "ffmpeg-failed", error: error.message };
  }
}
