import { startMjpegEncoder, writeFrame, finishEncoder, abortEncoder } from "./ffmpeg.mjs";
import {
  installLanguagePreset,
  bodyText,
  isTitleVisible,
  clickElementByText,
  dismissTitleOverlays,
  clickTitleStartInPage,
  setVirtualClockScale,
  probePageCubismCore,
  assertWebGLStage,
  watchWebGLStage,
  installRenderResolution
} from "./webgal-page.mjs";
import { live2dCoreMismatchWarning } from "../live2d-compat.mjs";
import { createRecorderPage } from "./browser.mjs";

// Deterministic recording via an externally-pumped in-page clock — the
// fallback driver for hosts where HeadlessExperimental.beginFrame traps the
// browser process (observed: chrome-headless-shell 131–158 on macOS 26 arm64
// dies with EXC_BREAKPOINT inside the beginFrame handler while the compositor
// itself is healthy and Page.captureScreenshot works fine).
//
// Emulation.setVirtualTimePolicy was measured NOT to drive rAF (ticks stall
// after the first few), so this driver goes one level lower: the page's whole
// clock (rAF queue, performance.now, Date.now, DOM timers) is virtualized
// in-page, and every frame is ticked explicitly from Node via CDP evaluate.
// Frames arrive through Page.startScreencast by default; static frames reuse
// the previous image and Page.captureScreenshot remains a compatibility
// fallback. No begin-frame flags or virtual-time policy are required.

const TITLE_SELECTOR = ".Title_button, [class*=\"Title_button\"]";
const CANVAS_SELECTOR = "#pixiCanvas, canvas";
const LANGUAGE_CLICK_PATTERN = /简体中文|简体|中文|Chinese|CHS|日本語|English/i;
const START_CLICK_PATTERN = /开始游戏|继续游戏|COMMENCER|CONTINUER|开始|继续|START|CONTINUE/i;

// Same clock virtualization as installVirtualClock (webgal-page.mjs), but the
// frame tick is driven externally: rAF becomes a queue drained once per tick,
// and window.__galcodeTickFrame() is the entry point the driver calls each
// frame. Callbacks that re-register rAF land in the NEXT tick's queue, so a
// self-scheduling loop (PIXI ticker, our auto-advancer) cannot starve a frame.
export async function installExternalFrameClock(page, frameMs, { profile = false } = {}) {
  await page.evaluateOnNewDocument((frameMs, profile) => {
    const realPerformanceNow = performance.now.bind(performance);
    const realDateNow = Date.now.bind(Date);
    const realRaf = window.requestAnimationFrame.bind(window);
    const realSetTimeout = window.setTimeout.bind(window);
    const realClearTimeout = window.clearTimeout.bind(window);
    const perfBase = realPerformanceNow();
    const dateBase = realDateNow();

    let virtualMs = 0;
    let clockScale = 1;
    let nextTimerId = 1;
    const timers = new Map();
    let rafQueue = [];
    let nextRafId = 1;

    performance.now = () => perfBase + virtualMs;
    Date.now = () => dateBase + virtualMs;
    window.__galcodeVirtualNow = () => virtualMs;
    window.__galcodeSetClockScale = (value) => { clockScale = value > 0 ? 1 : 0; };

    window.requestAnimationFrame = (callback) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    };

    window.setTimeout = (fn, delay = 0, ...args) => {
      const id = nextTimerId++;
      timers.set(id, { due: virtualMs + Math.max(0, Number(delay) || 0), fn, args, interval: 0 });
      return id;
    };
    window.setInterval = (fn, delay = 0, ...args) => {
      const id = nextTimerId++;
      const every = Math.max(1, Number(delay) || 0);
      timers.set(id, { due: virtualMs + every, fn, args, interval: every });
      return id;
    };
    window.clearTimeout = (id) => timers.delete(id);
    window.clearInterval = (id) => timers.delete(id);

    // --- deterministic per-character text fade-in -------------------------
    // WebGAL renders one <span> per character, each with its own
    // `animation: TextDelayShow ...` plus an inline animationDelay. The CSS
    // animation therefore advances on real wall-clock time. We pin
    // animation.currentTime to "virtual time since THIS batch's animation
    // started" and let the browser apply animationDelay itself (never subtract
    // it twice).
    const TEXT_ANIMATION_NAME = "TextDelayShow";
    let textBatch = null; // { startMs, animations: WeakSet }

    // Scoped to the textbox: querying every node each frame would be far too
    // expensive on a live game page.
    //
    // The class names below are the ones that actually reach the DOM. WebGAL
    // styles the spans through CSS Modules / emotion, so the readable name
    // `TextBox_textElement_start` is usually replaced by a generated hash
    // (`css-18lms89`). What stays literal is the marker suffix
    // `Textelement_start`, which IMSSTextbox.tsx and StandardTextbox.tsx append
    // by hand. Note the capital T: a case-sensitive `[class*='textElement']`
    // matches nothing, which silently disabled the whole sync.
    const TEXT_SELECTOR = [
      ".Textelement_start",
      ".TextBox_textElement_start",
      "[class*='Textelement']",
      "[class*='textElement']"
    ].join(", ");

    function collectTextAnimations() {
      const found = [];
      const elements = document.querySelectorAll(TEXT_SELECTOR);
      for (const element of elements) {
        let animations;
        try {
          animations = element.getAnimations ? element.getAnimations() : [];
        } catch {
          continue;
        }
        for (const animation of animations) {
          if (animation.animationName && animation.animationName !== TEXT_ANIMATION_NAME) continue;
          found.push({ element, animation });
        }
      }
      return found;
    }

    // Object identity is the only reliable batch signal. WebGAL rebuilds the
    // spans when the sentence changes, and a rebuilt <span> can carry the very
    // same text and even the same animation startTime, so a key made of those
    // strings would silently reuse the previous batch's virtual origin. The
    // WeakSet of animation objects below is that identity check.

    // A batch is "the same" as long as at least one of its animations is still
    // on screen. WebGAL may append spans as the sentence types out, and that
    // must not restart the fade for the characters already shown; only a
    // rebuild (new animation objects, no overlap at all) starts a new origin.
    function startsNewTextBatch(entries) {
      if (!textBatch) return true;
      for (const { animation } of entries) {
        if (textBatch.animations.has(animation)) return false;
      }
      return true;
    }

    function syncTextAnimations(virtualNowMs) {
      const entries = collectTextAnimations();
      if (!entries.length) {
        textBatch = null;
        return;
      }
      if (startsNewTextBatch(entries)) {
        // New batch: its own virtual origin is right now.
        textBatch = { startMs: virtualNowMs, animations: new WeakSet() };
      }
      const elapsed = Math.max(0, virtualNowMs - textBatch.startMs);
      for (const { animation } of entries) {
        try {
          if (!textBatch.animations.has(animation)) {
            textBatch.animations.add(animation);
            // Take the animation off the real clock before seeking it.
            animation.pause();
          }
          // currentTime is measured from the animation's own start, which is
          // exactly where animationDelay begins. The browser applies the delay
          // itself, so it must not be subtracted here.
          animation.currentTime = elapsed;
        } catch {
          // Non-CSS animations or detached nodes: leave them alone.
        }
      }
    }

    window.__galcodeTickFrame = (waitForPaint) => {
      virtualMs += frameMs * clockScale;
      const stamp = perfBase + virtualMs;
      const tickStart = realPerformanceNow();
      let timerTime = 0;
      if (clockScale > 0) {
        // Timers first (they may schedule rAF), then drain this frame's rAF queue.
        for (const [id, timer] of [...timers]) {
          if (timer.due > virtualMs) continue;
          const timerStart = profile ? realPerformanceNow() : 0;
          try {
            timer.fn(...timer.args);
          } catch (error) {
            console.error("[galcode external clock] timer callback failed:", error);
          }
          if (profile) timerTime += realPerformanceNow() - timerStart;
          if (timer.interval) {
            timer.due += timer.interval;
            if (timer.due <= virtualMs) timer.due = virtualMs + timer.interval;
          } else {
            timers.delete(id);
          }
        }
      }
      const queue = rafQueue;
      rafQueue = [];
      let cbTime = 0;
      for (const { callback } of queue) {
        const cbStart = profile ? realPerformanceNow() : 0;
        try {
          callback(stamp);
        } catch (error) {
          console.error("[galcode external clock] rAF callback failed:", error);
        }
        if (profile) cbTime += realPerformanceNow() - cbStart;
      }
      if (profile) {
        window.__galcodeTickStats = window.__galcodeTickStats || { ticks: 0, cb: 0, rafCount: 0, max: 0, total: 0, timer: 0, gl: {} };
        if (profile && !window.__galcodeRenderPatched) {
          window.__galcodeRenderPatched = true;
          let appRef = null;
          Object.defineProperty(window, "__PIXI_APP__", {
            configurable: true,
            get() { return appRef; },
            set(value) {
              appRef = value;
              if (value && typeof value.render === "function" && !value.__galcodeRenderWrapped) {
                const original = value.render.bind(value);
                value.__galcodeRenderWrapped = true;
                value.render = function (...args) {
                  const stats = window.__galcodeTickStats;
                  if (stats) stats.renders = (stats.renders || 0) + 1;
                  return original(...args);
                };
              }
            },
          });
        }
        if (profile && !window.__galcodeGlPatched) {
          window.__galcodeGlPatched = true;
          for (const proto of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
            if (!proto) continue;
            for (const name of ["texImage2D", "getShaderParameter", "getProgramParameter", "drawElements", "drawArrays", "bufferData", "linkProgram", "compileShader"]) {
              const original = proto.prototype[name];
              if (typeof original !== "function") continue;
              proto.prototype[name] = function (...args) {
                const stats = window.__galcodeTickStats;
                if (stats) stats.gl[name] = (stats.gl[name] || 0) + 1;
                return original.apply(this, args);
              };
            }
          }
        }
        const s = window.__galcodeTickStats;
        s.ticks += 1;
        s.cb += cbTime;
        s.rafCount += queue.length;
        s.timer += timerTime;
        s.total += realPerformanceNow() - tickStart;
        if (cbTime > s.max) s.max = cbTime;
      }
      // Per-character text fade-ins are CSS animations, and CSS animations run
      // on the REAL timeline — not the virtual clock. Without this, a fast host
      // has every character fully faded in by the time the screenshot is taken
      // while a slow host is still at opacity 0, for the exact same virtual
      // frame. Drive each batch's animation from its own virtual start instead.
      syncTextAnimations(virtualMs);

      if (waitForPaint) return window.__galcodeWaitForPaint();
    };

    // Wait for Chromium to commit the current frame WITHOUT advancing the
    // virtual clock. Both rAF and setTimeout are virtualized in this page, so
    // this must use the real ones captured above.
    window.__galcodeWaitForPaint = () => new Promise((resolve, reject) => {
      const timeout = realSetTimeout(
        () => reject(new Error("Chrome stopped painting. Keep the recording tab visible and the display awake.")),
        3000
      );
      realRaf(() => realRaf(() => {
        realClearTimeout(timeout);
        resolve();
      }));
    });
  }, frameMs, profile);
}

// Time-based auto-advancer for the external clock (performance.now is
// virtualized, so this cadence is fps-independent). Space goes out inside the
// tick so it lands between frames exactly like realtime mode.
export async function startExternalAutoAdvance(page, intervalMs) {
  await page.evaluate((interval) => {
    function sendKey() {
      const make = (type) => new KeyboardEvent(type, { key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true });
      document.dispatchEvent(make("keydown"));
      document.dispatchEvent(make("keyup"));
    }
    window.__galcodeVirtualAdvances = window.__galcodeVirtualAdvances || 0;
    let last = performance.now();
    const step = () => {
      const now = performance.now();
      if (now - last >= interval) {
        last = now;
        window.__galcodeVirtualAdvances += 1;
        sendKey();
      }
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  }, Math.max(250, Number(intervalMs) || 4000)).catch(() => {});
}

export async function readExternalClock(page) {
  return await page.evaluate(() => ({
    virtualMs: window.__galcodeVirtualNow?.() ?? 0,
    advances: window.__galcodeVirtualAdvances || 0
  })).catch(() => ({ virtualMs: 0, advances: 0 }));
}

async function startScreencastCapture(session, { width, height, quality, frameMs }) {
  const state = { delivered: 0, latest: null, waiters: [], staleTimeouts: 0 };
  const onFrame = (event) => {
    state.delivered += 1;
    state.latest = event.data;
    session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
    for (const waiter of state.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };
  session.on("Page.screencastFrame", onFrame);
  await session.send("Page.startScreencast", {
    format: "jpeg",
    quality,
    maxWidth: width,
    maxHeight: height,
    everyNthFrame: 1
  });
  return {
    get delivered() { return state.delivered; },
    get staleTimeouts() { return state.staleTimeouts; },
    // Returns `{ data, stale }`. `stale: true` means no new frame arrived in
    // time and `data` is the PREVIOUS image — callers must not encode it as a
    // new frame (that is what produced "freeze then jump" duplicates).
    async next(before) {
      if (state.delivered === before) {
        await new Promise((resolve) => {
          const waiter = { resolve, timer: null };
          waiter.timer = setTimeout(() => {
            state.waiters = state.waiters.filter((item) => item !== waiter);
            resolve();
          }, Math.max(60, frameMs * 4));
          state.waiters.push(waiter);
        });
      }
      if (state.delivered === before) {
        state.staleTimeouts += 1;
        return { data: state.latest, stale: true };
      }
      return { data: state.latest, stale: false };
    },
    async stop() {
      session.off("Page.screencastFrame", onFrame);
      for (const waiter of state.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      await session.send("Page.stopScreencast").catch(() => {});
    }
  };
}

export async function recordVtPolicy({
  browser,
  url,
  out,
  width,
  height,
  fps,
  durationSec,
  scriptTimed = false,
  ffmpeg = "ffmpeg",
  crf = 18,
  jpegQuality = 92,
  sceneDelayMs = 8000,
  autoAdvanceIntervalMs = 4000,
  requiredMocVersion = 0,
  stopOnTitle = false,
  connectedBrowser = false,
  resolution = 1,
  shouldStop = () => false,
  log = () => {}
} = {}) {
  const recordStarted = Date.now();
  const frameMs = 1000 / fps;
  const page = await createRecorderPage(browser);
  let session;
  const profile = { tickMs: 0, captureMs: 0, decodeMs: 0, writeMs: 0, staleFallbacks: 0, noopMs: 0 };
  let screencast = null;
  let staleStreak = 0;
  const staleLimit = Math.max(1, Number(process.env.GALCODE_VT_STALE_LIMIT) || 12);

  // Turn the screencast off and continue on plain Page.captureScreenshot. The
  // two readback paths must never run at the same time: on Mesa/llvmpipe the
  // concurrent readback destroys the WebGL context after the first frame.
  const switchToScreenshotCapture = async (reason) => {
    if (!screencast) return;
    const cast = screencast;
    screencast = null;
    await cast.stop().catch(() => {});
    log(`external-clock: ${reason}; switched to synchronized screenshots for the rest of the take`);
  };

  // Tick the page's clock by exactly one frame, then (optionally) capture.
  const pumpFrame = async (screenshot) => {
    try {
      const before = screencast?.delivered || 0;
      const tickStarted = performance.now();
      // With screencast the frame is delivered after paint, so the tick does
      // not need to block on compositing. The screenshot path does, because
      // captureScreenshot reads whatever is currently composited.
      await page.evaluate((paint) => window.__galcodeTickFrame(paint), screenshot && !screencast);
      profile.tickMs += performance.now() - tickStarted;
      if (process.env.GALCODE_RECORD_PROFILE === "1") {
        const noopStarted = performance.now();
        await page.evaluate(() => 1);
        profile.noopMs = (profile.noopMs || 0) + (performance.now() - noopStarted);
      }
      if (!screenshot) return null;
      const captureStarted = performance.now();
      if (screencast) {
        let frame = await screencast.next(before);
        // The very first frames after startScreencast can time out before the
        // compositor has produced anything at all. Wait once more before
        // declaring a stale repeat, otherwise the take dies on frame 1.
        if (!frame.data) {
          frame = await screencast.next(screencast.delivered);
        }
        profile.captureMs += performance.now() - captureStarted;
        if (frame.data && !frame.stale) {
          staleStreak = 0;
          return { data: frame.data, stale: false };
        }
        if (!frame.data) {
          // Nothing has ever been delivered. Stop the screencast first (the two
          // readback paths must not overlap) and take a plain screenshot so the
          // take can continue instead of dying on frame 1.
          await switchToScreenshotCapture("the screencast delivered no frame at all");
          const shot = await session.send("Page.captureScreenshot", {
            format: "jpeg",
            quality: jpegQuality,
            captureBeyondViewport: false,
            optimizeForSpeed: true
          });
          profile.captureMs += performance.now() - captureStarted;
          return { data: shot?.data ?? null, stale: false };
        }
        // No new screencast frame in time. Do NOT fall back to
        // Page.captureScreenshot here: on software rasterizers (Mesa/llvmpipe)
        // a screenshot readback concurrent with an active screencast kills the
        // WebGL context after the first frame. Report the repeat instead.
        profile.staleFallbacks += 1;
        staleStreak += 1;
        return { data: frame.data, stale: true };
      }
      const shot = await session.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: jpegQuality,
        captureBeyondViewport: false,
        optimizeForSpeed: true
      });
      profile.captureMs += performance.now() - captureStarted;
      return { data: shot?.data ?? null, stale: false };
    } catch (error) {
      throw new Error(`external-clock recording failed: ${error.message}`);
    }
  };
  const pump = async (frames) => {
    for (let i = 0; i < frames; i += 1) await pumpFrame(false);
  };
  const pumpUntil = async (predicate, maxFrames, label) => {
    for (let i = 0; i < maxFrames; i += 1) {
      await pumpFrame(false);
      if (await predicate()) return true;
    }
    const body = (await bodyText(page)).slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`external-clock mode: timed out waiting for ${label} after ${maxFrames} frames. Body: ${body}`);
  };
  const isVisible = async (selector) => await page.evaluate((quoted) => {
    const element = document.querySelector(JSON.parse(quoted));
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }, JSON.stringify(selector)).catch(() => false);
  const clickAt = async (x, y) => {
    await page.mouse.click(Math.round(x), Math.round(y)).catch(() => {});
  };

  try {
    if (connectedBrowser) await page.bringToFront();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    session = await page.createCDPSession();
    await installLanguagePreset(page);
    await installExternalFrameClock(page, frameMs, { profile: process.env.GALCODE_RECORD_PROFILE === "1" });
    const scaled = await installRenderResolution(page, resolution);
    if (scaled) log(`external-clock: rendering the stage at ${resolution}x pixel density (logical layout unchanged)`);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await pump(Math.round(fps / 2));
      const text = await bodyText(page);
      if (!/LANGUAGE SELECT|语言选择|Language Select/i.test(text)) break;
      if (!(await clickElementByText(page, LANGUAGE_CLICK_PATTERN))) await clickAt(width * 0.11, height * 0.55);
      log("external-clock: selected language on WebGAL language screen");
    }

    await clickAt(width / 2, height / 2);
    await pumpUntil(
      async () => (await isVisible(TITLE_SELECTOR)) || (await isVisible(CANVAS_SELECTOR)),
      fps * 45,
      "title screen or stage canvas"
    );
    if (await isTitleVisible(page)) {
      await pump(Math.round(fps / 2));
      for (let attempt = 0; attempt < 3 && await isTitleVisible(page); attempt += 1) {
        await dismissTitleOverlays(page);
        if (!(await clickTitleStartInPage(page)) && !(await clickElementByText(page, START_CLICK_PATTERN))) {
          await clickAt(width * 0.095, height * 0.26);
        }
        await pump(Math.max(2, Math.round(fps / 5)));
      }
      if (await isTitleVisible(page)) throw new Error("Could not enter the WebGAL story from the title screen.");
      log("external-clock: entered the WebGAL story");
    }

    await pumpUntil(() => isVisible(CANVAS_SELECTOR), fps * 45, "stage canvas");

    if (process.env.GALCODE_RECORD_PROFILE === "1") {
      const canvas = await page.evaluate(() => {
        const c = document.querySelector("canvas");
        if (!c) return null;
        const rect = c.getBoundingClientRect();
        const renderer = window.__PIXI_APP__?.renderer;
        return {
          backing: [c.width, c.height],
          css: [c.style.width, c.style.height],
          box: [Math.round(rect.width), Math.round(rect.height)],
          viewport: [innerWidth, innerHeight],
          resolution: renderer ? renderer.resolution : null,
        };
      }).catch(() => null);
      log(`external-clock profile: canvas ${JSON.stringify(canvas)}`);
    }

    if (requiredMocVersion >= 5) {
      const latest = await probePageCubismCore(page);
      if (latest === null || latest < requiredMocVersion) {
        log(`WARNING: ${live2dCoreMismatchWarning(requiredMocVersion, latest)}`);
      }
    }

    if (!scriptTimed) {
      await startExternalAutoAdvance(page, autoAdvanceIntervalMs);
      await pump(Math.max(4, Math.round(fps)));
    }
    const tickProbe = await page.evaluate(() => {
      window.__galcodeRafProbe = 0;
      window.requestAnimationFrame(() => { window.__galcodeRafProbe += 1; });
      return true;
    });
    await pumpFrame(false);
    const rafOk = await page.evaluate(() => window.__galcodeRafProbe === 1);
    if (!tickProbe || !rafOk) {
      throw new Error([
        "external-clock mode self-check failed: the in-page rAF queue did not drain on tick.",
        "Report the full log; do not work around with realtime."
      ].join(" "));
    }

    const settleFrames = Math.round((sceneDelayMs / 1000) * fps);
    if (scriptTimed) {
      await setVirtualClockScale(page, 0);
      const warmupFrames = Math.max(2, Math.round(fps / 4));
      log(`external-clock: warming up ${warmupFrames} frames with story clock held, then waiting for assets`);
      await pump(warmupFrames);
      await page.waitForNetworkIdle({ idleTime: 500, timeout: Math.max(1000, sceneDelayMs) }).catch((error) => {
        log(`external-clock: asset wait ended early (${error.message}); starting with the story clock held no longer`);
      });
      await setVirtualClockScale(page, 1);
    } else {
      log(`external-clock: pumping ${settleFrames} settle frames (${sceneDelayMs} ms virtual)`);
      await pump(settleFrames);
    }

    await watchWebGLStage(page);
    if (connectedBrowser || process.env.GALCODE_VT_CAPTURE === "screenshot") {
      log("external-clock: using synchronized screenshots");
    } else {
      screencast = await startScreencastCapture(session, { width, height, quality: jpegQuality, frameMs });
      log("external-clock: using screencast frame delivery");
    }
    const totalFrames = Math.max(1, Math.round(durationSec * fps));
    const encoder = startMjpegEncoder({ ffmpeg, out, fps, crf, log });
    let frames = 0;
    let stoppedOnTitle = false;
    const started = Date.now();
    // Encoding runs in its own chain so the ffmpeg write of frame N overlaps
    // the render+capture of frame N+1. The queue is bounded: at most
    // `writeWindow` frames may be in flight, which keeps memory flat while
    // still hiding the write behind the next render. Frames stay in order
    // because a single chain consumes the queue.
    const writeWindow = Math.max(1, Math.min(8, Number(process.env.GALCODE_WRITE_WINDOW) || 4));
    const pending = [];
    let writerChain = Promise.resolve();
    let writerError = null;
    let written = 0;
    const drainOne = () => {
      if (writerError) return writerChain;
      writerChain = writerChain.then(async () => {
        if (writerError) return;
        // The shift is deferred, so `pending.length` observed by the caller is
        // always ahead of what has actually been consumed. Take whatever is
        // there and stop when the queue is empty instead of assuming one
        // buffer per scheduled consumer.
        const buffer = pending.shift();
        if (!buffer) return;
        const writeStarted = performance.now();
        try {
          await writeFrame(encoder, buffer);
        } catch (error) {
          writerError = error;
          return;
        }
        profile.writeMs += performance.now() - writeStarted;
        written += 1;
        if (written === 1 || written % Math.max(1, Math.round(fps * 10)) === 0) {
          log(`external-clock: wrote frame ${written}/${totalFrames}`);
        }
      });
      return writerChain;
    };
    try {
      let iterStarted = performance.now();
      let profilerOn = false;
      if (process.env.GALCODE_RECORD_PROFILE === "1") {
        try {
          await session.send("Profiler.enable");
          await session.send("Profiler.setSamplingInterval", { interval: 500 });
          await session.send("Profiler.start");
          profilerOn = true;
        } catch (error) {
          log(`external-clock profile: CPU profiler unavailable (${error.message})`);
        }
      }
      const noCapture = process.env.GALCODE_VT_NO_CAPTURE === "1";
      while (frames < totalFrames && !shouldStop() && !stoppedOnTitle) {
        const loopStart = iterStarted;
        const frame = await pumpFrame(!noCapture);
        const afterPump = performance.now();
        if (frames % Math.max(1, Math.round(fps)) === 0) await assertWebGLStage(page);
        const afterAssert = performance.now();
        if (process.env.GALCODE_RECORD_PROFILE === "1") {
          profile.loopMs = (profile.loopMs || 0) + (afterAssert - loopStart);
          profile.pumpMs = (profile.pumpMs || 0) + (afterPump - loopStart);
          profile.assertMs = (profile.assertMs || 0) + (afterAssert - afterPump);
        }
        iterStarted = afterAssert;
        if (noCapture) {
          frames += 1;
          iterStarted = performance.now();
          continue;
        }
        if (!frame?.data) throw new Error("external-clock: frame capture returned no data");
        if (frame.stale && staleStreak >= staleLimit) {
          await switchToScreenshotCapture(`${staleStreak} consecutive frames missed the screencast window`);
        }
        const decodeStarted = performance.now();
        const buffer = Buffer.from(frame.data, "base64");
        profile.decodeMs += performance.now() - decodeStarted;
        pending.push(buffer);
        frames += 1;
        if (writerError) throw writerError;
        if (pending.length >= writeWindow) await drainOne();
        else drainOne();
        if (process.env.GALCODE_RECORD_PROFILE === "1") profile.tailMs = (profile.tailMs || 0) + (performance.now() - iterStarted);
        iterStarted = performance.now();

        if (stopOnTitle && frames % Math.max(1, Math.round(fps)) === 0 && frames * frameMs > 10000) {
          if (await isTitleVisible(page)) {
            stoppedOnTitle = true;
            log(`Title screen detected at ${(frames * frameMs / 1000).toFixed(1)}s virtual; stopping early (--stop-on-title)`);
          }
        }
      }
      if (profilerOn) {
        try {
          const { profile: cpu } = await session.send("Profiler.stop");
          const byId = new Map((cpu.nodes || []).map((n) => [n.id, n]));
          const self = new Map();
          const deltas = cpu.timeDeltas || [];
          const samples = cpu.samples || [];
          for (let i = 0; i < samples.length; i += 1) {
            const node = byId.get(samples[i]);
            if (!node) continue;
            const key = `${node.callFrame.functionName || "(anonymous)"} @ ${(node.callFrame.url || "").split("/").pop() || "?"}`;
            self.set(key, (self.get(key) || 0) + (deltas[i] || 0));
          }
          const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
          log(`external-clock profile: main-thread self-time top (${(samples.length / 1000).toFixed(1)}k samples): ${top.map(([k, v]) => `${k}=${(v / 1000).toFixed(2)}s`).join(" | ")}`);
        } catch (error) {
          log(`external-clock profile: CPU profile readback failed (${error.message})`);
        }
      }
      // Flush everything still queued before finalizing the encoder.
      while (pending.length > 0 && !writerError) await drainOne();
      await writerChain;
      if (writerError) throw writerError;
      await assertWebGLStage(page);
    } catch (error) {
      // Let queued frames land so ffmpeg sees a clean, ordered stream, then
      // abort. Dropping the queue mid-write would truncate a frame.
      await writerChain.catch(() => {});
      abortEncoder(encoder);
      throw error;
    } finally {
      if (screencast) await screencast.stop();
    }
    const finalClock = await readExternalClock(page).catch(() => null);
    const tickStats = await page.evaluate(() => window.__galcodeTickStats ?? null).catch(() => null);
    await page.close().catch(() => {});

    const result = await finishEncoder(encoder, { out });
    const wallSec = Math.max(0.001, (Date.now() - started) / 1000);
    log(`external-clock: captured ${frames}/${totalFrames} frames in ${wallSec.toFixed(2)}s wall time; virtual advances: ${finalClock?.advances ?? "?"}`);
    if (process.env.GALCODE_RECORD_PROFILE === "1") {
      log(`external-clock profile: init=${((started - recordStarted) / 1000).toFixed(2)}s tick=${(profile.tickMs / 1000).toFixed(2)}s capture=${(profile.captureMs / 1000).toFixed(2)}s decode=${(profile.decodeMs / 1000).toFixed(2)}s ffmpeg-write=${(profile.writeMs / 1000).toFixed(2)}s`);
      if (tickStats && tickStats.ticks > 0) {
        const perTick = profile.tickMs / tickStats.ticks;
        const inPage = tickStats.total / tickStats.ticks;
        log(`external-clock profile: page-raf=${(tickStats.cb / 1000).toFixed(2)}s per-frame-cb=${(tickStats.cb / tickStats.ticks).toFixed(1)}ms cbs-per-frame=${(tickStats.rafCount / tickStats.ticks).toFixed(1)} slowest-cb=${(tickStats.max / 1000).toFixed(2)}s`);
        log(`external-clock profile: per-tick=${perTick.toFixed(1)}ms in-page=${inPage.toFixed(1)}ms ipc+wait=${(perTick - inPage).toFixed(1)}ms timers=${(tickStats.timer / tickStats.ticks).toFixed(1)}ms`);
        log(`external-clock profile: loop=${((profile.loopMs || 0) / frames).toFixed(1)}ms/f pump=${((profile.pumpMs || 0) / frames).toFixed(1)}ms assert=${((profile.assertMs || 0) / frames).toFixed(1)}ms tail=${((profile.tailMs || 0) / frames).toFixed(1)}ms frames=${frames}`);
        const glTop = Object.entries(tickStats.gl || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${(v / tickStats.ticks).toFixed(1)}/f`).join(" ");
        log(`external-clock profile: gl-calls ${glTop}`);
        log(`external-clock profile: renders=${((tickStats.renders || 0) / tickStats.ticks).toFixed(2)}/f`);
        const canvas = await page.evaluate(() => {
          const c = document.querySelector("canvas");
          if (!c) return null;
          const app = document.getElementById("app");
          const rect = c.getBoundingClientRect();
          return {
            backing: [c.width, c.height],
            css: [c.style.width, c.style.height],
            box: [Math.round(rect.width), Math.round(rect.height)],
            appBox: app ? [app.style.width, app.style.height, app.style.scale] : null,
            viewport: [innerWidth, innerHeight],
          };
        }).catch(() => null);
        log(`external-clock profile: canvas ${JSON.stringify(canvas)}`);
        log(`external-clock profile: noop-evaluate=${((profile.noopMs || 0) / tickStats.ticks).toFixed(1)}ms per frame (main-thread latency baseline)`);
      }

    }
    if (result.partial) log(`ffmpeg exited with ${result.exitCode} but the output video exists — keeping it (partial success)`);
    if (profile.staleFallbacks > 0) {
      log(`external-clock: ${profile.staleFallbacks} frame(s) missed the screencast window and were encoded from the previous image`);
    }
    return {
      frames,
      duplicatedFrames: profile.staleFallbacks,
      staleFallbacks: profile.staleFallbacks,
      resolution,
      wallSec,
      effectiveFps: frames / wallSec,
      bytes: result.bytes,
      partial: result.partial,
      stoppedOnTitle,
      profile
    };
  } catch (error) {
    await page.close().catch(() => {});
    throw error;
  }
}
