import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { buildBgmMixPlan, mixBgm } from "../src/recorder/mix-bgm.mjs";
import { commandExists, probeMediaSeconds, runFfmpeg } from "../src/recorder/ffmpeg.mjs";

let tmp;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "galcode-mixbgm-test-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("buildBgmMixPlan", () => {
  it("builds atrim/afade/volume/amix chains and pads+trims to the exact video duration", () => {
    const plan = buildBgmMixPlan([
      { src: "/a.mp3", startSec: 0, endSec: 60, volume: 0.25, fadeIn: 2, fadeOut: 3 },
      { src: "/b.mp3", startSec: 60, endSec: 120, volume: 0.4, fadeIn: 1, fadeOut: 2 }
    ], 120);
    expect(plan.inputFiles).toEqual(["/a.mp3", "/b.mp3"]);
    const fc = plan.filterComplex;
    // atrim reads the SOURCE (offsetSec, default 0); adelay places it on the
    // finished video at startSec. The second track starts at 60s on the video
    // but still reads its source from 0s.
    expect(fc).toContain("[1:a]atrim=0:60.000");
    expect(fc).toContain("[2:a]atrim=0:60.000");
    expect(fc).toContain("adelay=0:all=1");
    expect(fc).toContain("adelay=60000:all=1");
    expect(fc).toContain("afade=t=in:d=2");
    expect(fc).toContain("afade=t=out:st=57.000:d=3");
    expect(fc).toContain("volume=0.25");
    // A silent base track anchors the mix: without it `duration=longest`
    // truncates the whole stream to the last delayed branch (a 12s film came out
    // with 8.02s of audio). The base is first and leads the amix list.
    expect(fc).toContain("anullsrc=r=44100:cl=mono,atrim=0:120.000");
    // The base must lead the amix list: trailing it still truncated to 8.02s.
    expect(fc).toContain("[bgmbase][bgm0][bgm1]amix=inputs=3:duration=longest:normalize=0");
    // Exact-duration contract: silence-pad up to the video length, trim down to it.
    expect(fc).toContain("apad=whole_dur=120.000");
    expect(fc).toContain("atrim=0:120.000[aout]");
  });

  it("clamps entries to the video duration and drops zero-length segments", () => {
    const plan = buildBgmMixPlan([
      { src: "/a.mp3", startSec: 100, endSec: 400, volume: 0.3 },
      { src: "/b.mp3", startSec: 150, endSec: 100 }, // inverted → dropped
      { src: "/c.mp3", startSec: 300 }              // starts at/after end → dropped
    ], 120);
    expect(plan.inputFiles).toEqual(["/a.mp3"]);
    expect(plan.filterComplex).toContain("atrim=0:20.000");
    expect(plan.filterComplex).toContain("adelay=100000:all=1");
    expect(plan.filterComplex).toContain("[bgmbase][bgm0]amix=inputs=2:duration=longest");
    expect(buildBgmMixPlan([{ src: "/x.mp3", startSec: 5, endSec: 5 }], 120)).toBeNull();
  });

  it("anchors the mix with a base track matching the soundtrack channel layout", () => {
    // amix inserts a channel converter when the base layout differs from the
    // material, and that converter rescales gain: a mono base against stereo
    // BGM summed the channels (+1.7 dB measured on s_Title.mp3) and a stereo
    // base against mono BGM upmixed it (-3.0 dB measured). Matching the probed
    // layout leaves the level at exactly the compiled volume.
    const stereo = buildBgmMixPlan(
      [{ src: "/a.mp3", startSec: 2, endSec: 8, volume: 0.55 }], 12, { channels: 2 }
    );
    expect(stereo.filterComplex).toContain("anullsrc=r=44100:cl=stereo,atrim=0:12.000");
    const mono = buildBgmMixPlan(
      [{ src: "/a.mp3", startSec: 2, endSec: 8, volume: 0.55 }], 12, { channels: 1 }
    );
    expect(mono.filterComplex).toContain("anullsrc=r=44100:cl=mono,atrim=0:12.000");
    // Unknown layout falls back to mono rather than guessing stereo.
    expect(buildBgmMixPlan([{ src: "/a.mp3", startSec: 0, endSec: 5 }], 12, { channels: 0 }).filterComplex)
      .toContain("cl=mono");
  });
});

describe("mixBgm", () => {
  it("skips cleanly when the project has no bgm entries", async () => {
    await fs.writeFile(path.join(tmp, "story.json"), JSON.stringify({ title: "t", bgm: [] }));
    const result = await mixBgm(tmp, path.join(tmp, "final.mp4"), {});
    expect(result.mixed).toBe(false);
    expect(result.reason).toBe("no-bgm");
  });

  it("skips when bgm entries reference missing files", async () => {
    await fs.writeFile(path.join(tmp, "story.json"), JSON.stringify({
      bgm: [{ assetName: "nope.mp3", assetPath: path.join(tmp, "nope.mp3"), startSec: 0, endSec: 10 }]
    }));
    const result = await mixBgm(tmp, path.join(tmp, "final.mp4"), {});
    expect(result).toMatchObject({ mixed: false, reason: "no-bgm-files" });
  });
});

// Real ffmpeg mux: only when ffmpeg+ffprobe are on PATH (they are a record-time
// requirement); otherwise this block skips so hermetic CI stays green.
describe("mixBgm with real ffmpeg", () => {
  it("produces an aac stream whose duration matches the video exactly", async (t) => {
    if (!(await commandExists("ffmpeg")) || !(await commandExists("ffprobe"))) {
      return t.skip("ffmpeg/ffprobe not on PATH");
    }
    // 3s silent video + a 10s 440Hz tone as "BGM".
    const video = path.join(tmp, "video.mp4");
    const tone = path.join(tmp, "tone.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=10:d=3", "-pix_fmt", "yuv420p", "-c:v", "libx264", video]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=10", tone]);

    await fs.mkdir(path.join(tmp, "game", "bgm"), { recursive: true });
    await fs.copyFile(tone, path.join(tmp, "game", "bgm", "tone.wav"));
    await fs.writeFile(path.join(tmp, "story.json"), JSON.stringify({
      title: "t",
      _totalDurationSec: 99, // deliberately wrong: the probe must win
      bgm: [{ assetName: "tone.wav", startSec: 0, endSec: 10, volume: 0.5, fadeIn: 0.5, fadeOut: 0.5 }]
    }));

    const result = await mixBgm(tmp, video, {});
    expect(result.mixed).toBe(true);
    const duration = await probeMediaSeconds(video);
    expect(Math.abs(duration - 3)).toBeLessThan(0.35); // aac frame granularity
  }, 60000);

  it("keeps the compiled volume on a stereo soundtrack (no channel-convert gain)", async (t) => {
    if (!(await commandExists("ffmpeg")) || !(await commandExists("ffprobe"))) {
      return t.skip("ffmpeg/ffprobe not on PATH");
    }
    const video = path.join(tmp, "video.mp4");
    const tone = path.join(tmp, "stereo-tone.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=10:d=4", "-pix_fmt", "yuv420p", "-c:v", "libx264", video]);
    // Explicit stereo layout (aformat duplicates the channel at unity gain);
    // `-ac 2` would rescale the mono source by 0.707 and muddy the baseline.
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-af", "volume=-6dB,aformat=channel_layouts=stereo", tone]);
    await fs.mkdir(path.join(tmp, "game", "bgm"), { recursive: true });
    await fs.copyFile(tone, path.join(tmp, "game", "bgm", "stereo-tone.wav"));
    await fs.writeFile(path.join(tmp, "story.json"), JSON.stringify({
      bgm: [{ assetName: "stereo-tone.wav", startSec: 1, endSec: 4, volume: 0.5, fadeIn: 0, fadeOut: 0 }]
    }));

    const result = await mixBgm(tmp, video, {});
    expect(result.mixed).toBe(true);

    // Measure the mixed soundtrack over a steady window after the 1s entry.
    const mixed = path.join(tmp, "mixed.wav");
    await runFfmpeg(["-y", "-i", video, "-vn", "-c:a", "pcm_s16le", mixed]);
    // Compare against the material actually written, not an assumed source
    // level: sine's default amplitude is 1/8 (-18.1 dBFS).
    const sourcePeak = await measurePeakDb(tone, 0, 4);
    const expected = sourcePeak + 20 * Math.log10(0.5);
    const peak = await measurePeakDb(mixed, 1.5, 3.0);
    // ±1 dB covers aac slack while still rejecting the +1.7 dB stereo-sum and
    // the -3.0 dB upmix that a mismatched anchor track introduces.
    expect(peak).toBeGreaterThan(expected - 1);
    expect(peak).toBeLessThan(expected + 1);
  }, 60000);
});

// runFfmpeg deliberately drops stderr on success, so read volumedetect's report
// from a direct spawn instead of widening the recorder helper's contract.
function measurePeakDb(file, fromSec, toSec) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-hide_banner", "-i", file,
      "-af", `atrim=${fromSec}:${toSec},asetpts=PTS-STARTPTS,volumedetect`,
      "-f", "null", "-"
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`volumedetect failed (${code}): ${stderr.slice(-500)}`));
      const m = /max_volume:\s*(-?[\d.]+) dB/.exec(stderr);
      resolve(m ? Number(m[1]) : NaN);
    });
  });
}
