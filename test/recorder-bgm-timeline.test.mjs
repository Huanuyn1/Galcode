import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  createBgmSchedule,
  finalizeBgmSchedule,
  mergeBgmEntries,
  normalizeVolume,
  recordBgmPlay,
  recordBgmStop
} from "../src/bgm-timeline.mjs";
import { buildBgmMixPlan, mixBgm } from "../src/recorder/mix-bgm.mjs";
import { commandExists, probeMediaSeconds, runFfmpeg } from "../src/recorder/ffmpeg.mjs";

let tmp;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "galcode-bgm-test-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("bgm schedule (compile-time events)", () => {
  it("keeps the first scene silent and enters on the second", () => {
    const schedule = createBgmSchedule();
    // Scene 1 (0-10s) has no bgm event at all.
    recordBgmPlay(schedule, { assetName: "theme.mp3", atSec: 10, volume: 55, fadeIn: 1.8 });
    const entries = finalizeBgmSchedule(schedule, { totalSec: 30 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ assetName: "theme.mp3", startSec: 10, endSec: 30 });
    expect(entries[0].volume).toBeCloseTo(0.55, 5);
    expect(entries[0].fadeIn).toBeCloseTo(1.8, 5);
  });

  it("closes a track on stop and starts the SAME file again as a second entry", () => {
    const schedule = createBgmSchedule();
    recordBgmPlay(schedule, { assetName: "theme.mp3", atSec: 4, volume: 55 });
    recordBgmStop(schedule, { atSec: 8, fadeOut: 1 });
    recordBgmPlay(schedule, { assetName: "theme.mp3", atSec: 10, volume: 55 });
    const entries = finalizeBgmSchedule(schedule, { totalSec: 12 });
    // Not deduplicated by file name: two distinct windows on the timeline.
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ startSec: 4, endSec: 8, fadeOut: 1 });
    expect(entries[1]).toMatchObject({ startSec: 10, endSec: 12 });
  });

  it("replaces a still-playing track when a new one starts", () => {
    const schedule = createBgmSchedule();
    recordBgmPlay(schedule, { assetName: "a.mp3", atSec: 0 });
    recordBgmPlay(schedule, { assetName: "b.mp3", atSec: 6 });
    const entries = finalizeBgmSchedule(schedule, { totalSec: 10 });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ assetName: "a.mp3", startSec: 0, endSec: 6, fadeOut: 0 });
    expect(entries[1]).toMatchObject({ assetName: "b.mp3", startSec: 6, endSec: 10 });
  });

  it("normalizes WebGAL 0..100 volumes and keeps 0..1 values", () => {
    expect(normalizeVolume(55)).toBeCloseTo(0.55, 5);
    expect(normalizeVolume(0.25)).toBeCloseTo(0.25, 5);
    expect(normalizeVolume(undefined)).toBeCloseTo(0.55, 5);
  });

  it("keeps legacy top-level bgm but drops a duplicate of a derived window", () => {
    const derived = [{ assetName: "theme.mp3", startSec: 4, endSec: 8 }];
    const legacy = [
      { assetName: "theme.mp3", startSec: 4, endSec: 8 },   // duplicate → dropped
      { assetName: "theme.mp3", startSec: 20, endSec: 25 }, // different window → kept
      { assetName: "other.mp3", startSec: 4, endSec: 8 }    // different file → kept
    ];
    const merged = mergeBgmEntries(derived, legacy);
    expect(merged).toHaveLength(3);
    expect(merged.filter((e) => e.startSec === 20)).toHaveLength(1);
    expect(merged.filter((e) => e.assetName === "other.mp3")).toHaveLength(1);
  });
});

describe("buildBgmMixPlan separates source offset from timeline placement", () => {
  it("reads the source from offsetSec but delays entry until startSec", () => {
    const plan = buildBgmMixPlan([
      { src: "/a.mp3", startSec: 20, endSec: 30, offsetSec: 5, volume: 0.5, fadeIn: 0, fadeOut: 0 }
    ], 40);
    const fc = plan.filterComplex;
    expect(fc).toContain("atrim=5:15");   // source window: offsetSec .. offsetSec+dur
    expect(fc).toContain("adelay=20000:all=1"); // audible from 20s on the video
    expect(fc).not.toContain("atrim=20:30");
  });

  it("defaults offsetSec to 0 and still delays to startSec", () => {
    const plan = buildBgmMixPlan([{ src: "/a.mp3", startSec: 6, endSec: 9 }], 10);
    expect(plan.filterComplex).toContain("atrim=0:3");
    expect(plan.filterComplex).toContain("adelay=6000:all=1");
  });
});

// ---- real ffmpeg: silence / entry / stop / restart / fade, measured on audio ----

function runFfmpegCapturingStderr(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stderr) : reject(new Error(stderr))));
  });
}

// Max sample level (dBFS) over a window of the finished file.
async function maxVolumeDb(file, fromSec, durSec) {
  const stderr = await runFfmpegCapturingStderr([
    "-hide_banner", "-nostats", "-ss", String(fromSec), "-t", String(durSec), "-i", file,
    "-vn", "-af", "volumedetect", "-f", "null", "-"
  ]);
  const match = stderr.match(/max_volume:\s*(-?[\d.]+|-inf) dB/);
  if (!match) throw new Error(`no max_volume in ffmpeg output:\n${stderr.slice(-800)}`);
  return match[1] === "-inf" ? -120 : Number(match[1]);
}

async function audioStreamInfo(file) {
  const child = spawn("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries",
    "stream=codec_name,duration", "-of", "json", file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk.toString(); });
  await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return JSON.parse(out).streams || [];
}

describe("mixBgm audio placement with real ffmpeg", () => {
  it("is silent before the first entry, audible after it, quiet again after the stop, and back for the same file", async (t) => {
    if (!(await commandExists("ffmpeg")) || !(await commandExists("ffprobe"))) {
      return t.skip("ffmpeg/ffprobe not on PATH");
    }
    const video = path.join(tmp, "video.mp4");
    const tone = path.join(tmp, "tone.wav");
    // 12s silent video; a steady 440Hz tone as the single BGM file.
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=10:d=12",
      "-pix_fmt", "yuv420p", "-c:v", "libx264", video]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
      "-af", "volume=6dB", "-c:a", "pcm_s16le", tone]);

    await fs.mkdir(path.join(tmp, "game", "bgm"), { recursive: true });
    await fs.copyFile(tone, path.join(tmp, "game", "bgm", "theme.wav"));

    // Scene 1 (0-4s): no music. Scene 2 (4-8s): enters. 8-10s: stopped.
    // Scene 4 (10-12s): the SAME file starts again.
    await fs.writeFile(path.join(tmp, "story.json"), JSON.stringify({
      title: "bgm-placement",
      _totalDurationSec: 12,
      bgm: [
        { assetName: "theme.wav", assetPath: "game/bgm/theme.wav", startSec: 4, endSec: 8, offsetSec: 0, volume: 0.5, fadeIn: 1, fadeOut: 0 },
        { assetName: "theme.wav", assetPath: "game/bgm/theme.wav", startSec: 10, endSec: 12, offsetSec: 0, volume: 0.5, fadeIn: 0, fadeOut: 0 }
      ]
    }));

    const result = await mixBgm(tmp, video, {});
    expect(result.mixed).toBe(true);

    // Stream + duration contract.
    const streams = await audioStreamInfo(video);
    expect(streams).toHaveLength(1);
    expect(streams[0].codec_name).toBe("aac");
    const duration = await probeMediaSeconds(video);
    expect(Math.abs(duration - 12)).toBeLessThan(0.35);

    // Actual levels: silence → entry → silence → same file again.
    const beforeEntry = await maxVolumeDb(video, 0.5, 2.5);
    const duringEntry = await maxVolumeDb(video, 5, 2);
    const afterStop = await maxVolumeDb(video, 8.3, 1.2);
    const afterRestart = await maxVolumeDb(video, 10.4, 1.2);
    expect(beforeEntry).toBeLessThan(-60);
    expect(duringEntry).toBeGreaterThan(-20);
    expect(afterStop).toBeLessThan(-60);
    expect(afterRestart).toBeGreaterThan(-20);

    // Fade-in: 1s ramp from 4s, so the first 0.2s is quieter than mid-entry.
    const atFadeStart = await maxVolumeDb(video, 4.02, 0.18);
    const atFadeEnd = await maxVolumeDb(video, 6.5, 0.5);
    expect(atFadeStart).toBeLessThan(atFadeEnd - 6);
  }, 120000);
});
