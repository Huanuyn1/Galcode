import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { killChildTree } from "../proc.mjs";
import { ensureRecorderBrowser, launchRecorderBrowser, closeBrowserTree, markRecorderQuirks, resolveRecorderBrowserUrl, connectRecorderBrowser, probeRecorderRaster, backendRequiresHardware, readRecorderRenderer } from "./browser.mjs";
import { isHardwareRenderer } from "./turnip.mjs";
import { assertFfmpegAvailable } from "./ffmpeg.mjs";
import { recordRealtime } from "./realtime.mjs";
import { recordDeterministic } from "./deterministic.mjs";
import { recordVtPolicy } from "./vt-policy.mjs";
import { mixBgm } from "./mix-bgm.mjs";
import { scanMoc3Versions } from "../live2d-compat.mjs";

// `galcode record` orchestration, ported from legacy recordProject (~:2841):
// resolve the duration contract (--duration wins, else the compiled story
// timeline), auto-start the WebGAL preview when no --url is given, record with
// the pinned headless browser, post-mix BGM, and never leave a chromium/vite
// process behind.
//
// Timeout rule (legacy): max(180s, duration*2 + 180s). On timeout the capture
// loop stops and ffmpeg finalizes whatever it has — a partial valid video
// beats a dead .mp4 without a moov atom.

export async function readStoryTiming(projectDir) {
  const storyPath = path.join(projectDir, "story.json");
  if (!fssync.existsSync(storyPath)) return { durationSec: 0, scriptTimed: false };
  try {
    const story = JSON.parse(await fs.readFile(storyPath, "utf8"));
    return {
      durationSec: Number(story._totalDurationSec || story.durationSec || 0),
      scriptTimed: Number(story._timingVersion || 0) >= 2
    };
  } catch {
    return { durationSec: 0, scriptTimed: false };
  }
}

export async function readStoryDuration(projectDir) {
  return (await readStoryTiming(projectDir)).durationSec;
}

export function resolveRecordMode(flags = {}) {
  // deterministic is the default: the virtual frame clock keeps output smooth
  // regardless of host load. realtime is the legacy wall-clock fallback.
  const raw = String(flags.mode || (flags.realtime ? "realtime" : "deterministic")).toLowerCase();
  if (raw === "realtime" || raw === "deterministic") return raw;
  throw new Error(`Unknown --mode: ${raw}. Use realtime or deterministic.`);
}

export function recordTimeoutMs(durationSec, flags = {}) {
  // realtime capture runs at wall-clock speed (duration*2 is generous);
  // deterministic mode renders as fast as SwiftShader can — observed ~10
  // virtual fps at 720p60, i.e. ~6x wall time. Give it headroom.
  const perSecond = resolveRecordMode(flags) === "deterministic" ? 8000 : 2000;
  return Number(flags.recordTimeout || Math.max(180000, durationSec * perSecond + 180000));
}

export async function recordProject(projectDir, flags = {}, deps = {}) {
  const log = flags.quiet ? () => {} : (line) => console.log(line);
  const recordStarted = Date.now();
  const profile = (name, started) => {
    if (process.env.GALCODE_RECORD_PROFILE === "1") log(`record profile: ${name}=${((Date.now() - started) / 1000).toFixed(2)}s`);
  };
  projectDir = path.resolve(projectDir);
  if (!fssync.existsSync(path.join(projectDir, "game", "scene", "start.txt")) && !flags.url) {
    throw new Error(`Not a compiled Galcode project: ${projectDir} (missing game/scene/start.txt — run \`galcode compile\` or \`galcode yolo\` first)`);
  }

  const storyTiming = await readStoryTiming(projectDir);
  const durationSec = Number(flags.duration || flags.durationSec || storyTiming.durationSec || 180);
  // --video-out is the video path. (--out belongs to make/yolo as the PROJECT
  // dir; the record command translates its own --out into --video-out.)
  const out = path.resolve(flags.videoOut || path.join(projectDir, "final.mp4"));
  const width = Number(flags.width || 1280);
  const height = Number(flags.height || 720);
  const browserUrl = resolveRecorderBrowserUrl(flags);
  // GALCODE_GPU=turnip 只对自启的 headless 浏览器有意义：接外部浏览器时渲染由对方负责，
  // 既不会加 Turnip 参数，也不会校验 renderer。不说明的话用户会以为硬件路径生效了。
  if (browserUrl && backendRequiresHardware()) {
    log("GALCODE_GPU=turnip 在 --browser-url 下不生效：渲染由外部浏览器负责，本次不启用 Turnip，也不校验 renderer。");
  }
  const fps = Number(flags.fps || (browserUrl ? 24 : 60));
  const mode = resolveRecordMode(flags);
  const ffmpegCommand = String(flags.ffmpeg || "ffmpeg");

  // ffmpeg is required-for-record: fail before touching the browser.
  await assertFfmpegAvailable(ffmpegCommand);

  // Everything after this point is wrapped so the preview server and the
  // browser are killed on ANY failure — a leaked detached child keeps the
  // CLI process alive and holds the port.
  let autoServer = null;
  let browser = null;
  let tempDir = null;
  let timedOut = false;
  const timeoutMs = recordTimeoutMs(durationSec, flags);
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    log(`Recording timed out after ${Math.round(timeoutMs / 1000)}s; finalizing partial output…`);
  }, timeoutMs);
  timeoutTimer.unref?.();
  const onSignal = (signal) => {
    log(`Received ${signal}; stopping recording…`);
    timedOut = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    let url = flags.url || "";
    const previewStarted = Date.now();
    if (!url) {
      if (!deps.startWebGALPreview) throw new Error("No --url given and no WebGAL preview starter is available.");
      autoServer = await deps.startWebGALPreview(projectDir, flags);
      url = autoServer.url;
    }
    profile("preview-ready", previewStarted);

    const browserSetupStarted = Date.now();
    const ensureBrowser = deps.ensureBrowser || ensureRecorderBrowser;
    const { executablePath, needsNoSandbox, deterministicDriver } = browserUrl ? {} :
      await ensureBrowser({ cacheDir: flags.browserCacheDir ? path.resolve(flags.browserCacheDir) : undefined, log });
    profile("browser-ready", browserSetupStarted);
    await fs.mkdir(path.dirname(out), { recursive: true });
    tempDir = await fs.mkdtemp(path.join(path.dirname(out), ".galcode-record-"));
    const recording = path.join(tempDir, path.basename(out));

    // moc3 v5 (Cubism 5 / chara pack) needs a matching core; the recorder
    // probes the page authoritatively and warns when the runtime is too old.
    const mocScan = await scanMoc3Versions(path.join(projectDir, "game"));

    log(`Recording ${width}x${height} @ ${fps} fps, ${durationSec}s, mode=${mode} → ${out}`);
    const launch = deps.launchBrowser || launchRecorderBrowser;
    const recorderArgs = {
      url,
      out: recording,
      width,
      height,
      fps,
      durationSec,
      scriptTimed: storyTiming.scriptTimed,
      ffmpeg: ffmpegCommand,
      crf: flags.crf !== undefined ? Number(flags.crf) : 18,
      startDelayMs: Number(flags.startDelay || 1500),
      sceneDelayMs: Number(flags.sceneDelay || 8000),
      autoAdvanceIntervalMs: flags.clickInterval ? Number(flags.clickInterval) : 4000,
      noAutoplay: Boolean(flags.noAutoplay),
      stopOnTitle: Boolean(flags.stopOnTitle),
      requiredMocVersion: mocScan.maxVersion || 0,
      connectedBrowser: Boolean(browserUrl),
      // Software rasterizers (SwiftShader, llvmpipe) are fill-rate bound, so
      // the 2560x1440 stage is the single biggest per-frame cost. WebGAL lays
      // the stage out logically and scales `#app` with CSS, so lowering the
      // renderer's pixel density keeps the composition identical. 0.5 = a
      // quarter of the pixels; --resolution overrides it (1 restores native).
      resolution: flags.resolution !== undefined ? Number(flags.resolution) : 0.5,
      shouldStop: () => timedOut,
      log
    };
    const isCrash = (error) => /Target closed|Session closed|Target crashed|Connection closed/i.test(String(error?.message || error));
    // On llvmpipe the WebGL context sporadically dies early in a take (the GPU
    // process is being hammered while the stage warms up). It is not a slow
    // corruption: the same take re-runs cleanly, so the only recovery is to
    // start over from a fresh browser. That is safe because every attempt
    // deletes the partial output at the top of this loop and re-records from
    // frame 0 — a retry can never stitch two different runs together.
    const isContextLoss = (error) => /lost its WebGL context/i.test(String(error?.message || error));
    const CONTEXT_LOSS_RETRIES = 3;
    let contextLossRetries = 0;

    // deterministic has two drivers: beginFrame (default; proven smooth) and
    // vt-policy (fallback for hosts where beginFrame traps the browser process,
    // e.g. macOS 26 arm64 — the trap is inside the beginFrame handler itself,
    // and --no-sandbox does NOT help there). Crash-pattern errors walk the
    // ladder: beginFrame → beginFrame+noSandbox → vt-policy.
    let driver = mode === "deterministic" ? (browserUrl ? "vt-policy" : deterministicDriver || "beginFrame") : "realtime";
    let noSandbox = Boolean(needsNoSandbox);
    let stats;
    for (;;) {
      try {
        await fs.rm(recording, { force: true });
        const vt = driver === "vt-policy";
        const driverStarted = Date.now();
        if (browserUrl) {
          browser = await (deps.connectBrowser || connectRecorderBrowser)(browserUrl);
          const renderer = await (deps.probeRaster || probeRecorderRaster)(browser);
          log(`Chrome WebGL capture verified: ${renderer}`);
        } else {
          browser = await launch({ executablePath, mode: vt ? "realtime" : mode, width, height, noSandbox });
          // 正式取帧前核实渲染器，避免 ANGLE 悄悄回退到 SwiftShader，出了片才发现还在用 CPU。
          if (backendRequiresHardware()) {
            const renderer = await (deps.readRenderer || readRecorderRenderer)(browser);
            if (!isHardwareRenderer(renderer)) {
              throw new Error(`GALCODE_GPU=turnip 但 ANGLE 退回了软件渲染（renderer: ${renderer || "unknown"}）。` +
                "通常是 GPU 子进程起不来或 KGSL 设备节点不可用。");
            }
            log(`Hardware renderer verified: ${renderer}`);
          }
        }
        profile(`browser-launch:${driver}`, driverStarted);
        const record = vt
          ? (deps.recordVtPolicy || recordVtPolicy)
          : mode === "deterministic"
            ? (deps.recordDeterministic || recordDeterministic)
            : (deps.recordRealtime || recordRealtime);
        stats = await record({ browser, ...recorderArgs });
        profile(`driver-total:${driver}`, driverStarted);
        if (!browserUrl && (vt || (noSandbox && !needsNoSandbox))) {
          await markRecorderQuirks(flags.browserCacheDir ? path.resolve(flags.browserCacheDir) : undefined, {
            needsNoSandbox: noSandbox || undefined,
            deterministicDriver: vt ? "vt-policy" : undefined
          });
        }
        break;
      } catch (error) {
        if (!browserUrl && isContextLoss(error) && contextLossRetries < CONTEXT_LOSS_RETRIES) {
          contextLossRetries += 1;
          await closeBrowserTree(browser);
          browser = null;
          log(`The stage lost its WebGL context; restarting the browser and re-recording from frame 0 (attempt ${contextLossRetries}/${CONTEXT_LOSS_RETRIES})…`);
          continue;
        }
        if (browserUrl || !isCrash(error)) throw error;
        await closeBrowserTree(browser);
        browser = null;
        if (!noSandbox) {
          noSandbox = true;
          log("Browser died mid-record (sandbox kill); retrying with --no-sandbox…");
        } else if (mode === "deterministic" && driver !== "vt-policy") {
          driver = "vt-policy";
          log("beginFrame traps this host's browser process; falling back to the external-clock deterministic driver (in-page clock + screencast)…");
        } else {
          throw error;
        }
      }
    }

    clearTimeout(timeoutTimer);
    const outStat = fssync.statSync(recording, { throwIfNoEntry: false });
    if (!outStat || outStat.size === 0) throw new Error(`Recording produced no output: ${out}`);

    // The silent take is the expensive artifact here — on software rendering
    // it can represent hours of work. mixBgm already absorbs its own ffmpeg
    // failures; this guard ensures NO mix error can ever cost the dry take:
    // the recording still lands at `out`, just without the soundtrack.
    const mix = await (deps.mixBgm || mixBgm)(projectDir, recording, {
      ffmpeg: ffmpegCommand,
      noBgm: flags.noBgm,
      log,
      warn: (line) => console.warn(line)
    }).catch((error) => {
      console.warn(`BGM mixing failed unexpectedly; keeping the unmixed recording: ${error?.message || error}`);
      return { mixed: false, reason: "mix-error", error: String(error?.message || error) };
    });
    await fs.rename(recording, out);
    log(`Recorded ${out} (${outStat.size} bytes${mix.mixed ? `, BGM mixed: ${mix.tracks} track(s)` : ""})`);
    if (timedOut) log("Note: recording stopped early (timeout/signal); the output is a valid partial recording.");
    return { out, durationSec, mode, ...stats, bgm: mix };
  } finally {
    const cleanupStarted = Date.now();
    clearTimeout(timeoutTimer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (browserUrl) {
      if (browser) await browser.disconnect();
    } else {
      await closeBrowserTree(browser);
    }
    if (autoServer?.child) killChildTree(autoServer.child);
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    profile("cleanup", cleanupStarted);
    profile("total", recordStarted);
  }
}
