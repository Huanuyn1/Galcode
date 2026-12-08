import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { probeAudioChannels, probeAudioSampleRate, probeMediaSeconds, runFfmpeg } from "./ffmpeg.mjs";

// 录制只采集画面，BGM 通过编译时生成的 story.bgm[] 在录完后混入。
// 按视频时长补静音或裁切，封装时使用 `-c:v copy -c:a aac`，不重编码画面。
// `offsetSec` 是源文件内的读取位置（`atrim`），`startSec` 是成片里的入场时间（`adelay`）。

export function buildBgmMixPlan(entries, videoSec, { channels = 1, sampleRate = 44100 } = {}) {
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
    // 先裁剪源音频、应用音量与淡入淡出，再放到成片时间轴。`all=1` 对每个声道应用相同延迟。
    filterParts.push(
      `[${inputIndex}:a]atrim=${offset}:${(offset + dur).toFixed(3)},asetpts=PTS-STARTPTS,` +
      `afade=t=in:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)},` +
      `volume=${vol},adelay=${delayMs}:all=1[${label}]`
    );
  }

  if (!labels.length) return null;

  const mixInputs = labels.map((label) => `[${label}]`).join("");
  const exact = videoSec.toFixed(3);
  // 把与视频等长的静音基轨放在 amix 的第一个输入。
  // 实测 12 秒视频若没有这条基轨，或把它放在末尾，延迟入场后音轨会在约 8.02 秒被截断。
  //
  // 基轨与配乐使用相同的声道布局，避免 amix 自动转换声道时改变量级。
  // 实测单声道基轨加立体声配乐约增加 1.7 dB；反过来约降低 3.0 dB。
  const layout = Number(channels) >= 2 ? "stereo" : "mono";
  // 采样率同理：基轨固定 44.1k 会把 48k 的配乐重采样掉。
  const rate = Number(sampleRate) > 0 ? Math.round(Number(sampleRate)) : 44100;
  filterParts.push(`anullsrc=r=${rate}:cl=${layout},atrim=0:${exact},asetpts=PTS-STARTPTS[bgmbase]`);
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
  // 优先以工程目录解析编译生成的相对路径；旧工程若保存了绝对路径，也保留兼容查找。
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
  // 按实际配乐的声道数与采样率建立静音基轨。
  const channels = await probeAudioChannels(entries[0].src, ffprobe);
  const sampleRate = await probeAudioSampleRate(entries[0].src, ffprobe);
  const plan = buildBgmMixPlan(entries, videoSec, { channels, sampleRate });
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
