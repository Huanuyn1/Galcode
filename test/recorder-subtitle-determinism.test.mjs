import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import {
  recorderBrowserStatus,
  recorderCacheDir,
  launchRecorderBrowser,
  closeBrowserTree
} from "../src/recorder/browser.mjs";
import { installExternalFrameClock } from "../src/recorder/vt-policy.mjs";

// Per-character subtitle fade-in under the deterministic recorder must depend on
// the VIRTUAL frame clock, not on how fast the host happens to run. The page
// below mimics WebGAL: one span per character, each with
// `animation: TextDelayShow 1000ms` and an inline animationDelay of 100ms per
// character. A second sentence appears only after a few seconds.
//
// The same virtual frame sequence is driven with two very different real-time
// pacing profiles; the visible characters and their opacity must agree.

const FRAME_MS = 1000 / 30;
const FADE_MS = 1000;
const CHAR_DELAY_MS = 100;
const FIRST_SENTENCE = "第一句话出现了";
const SECOND_SENTENCE = "第二句话也来了";

const PAGE = "data:text/html," + encodeURIComponent(`<!doctype html><html><head><style>
  .textElement { display: inline-block; opacity: 0;
    animation: TextDelayShow ${FADE_MS}ms ease-out forwards; }
  @keyframes TextDelayShow { 0% { opacity: 0 } 100% { opacity: 1 } }
</style></head><body><div id="box"></div><script>
window.__buildText = (text) => {
  const box = document.getElementById("box");
  box.textContent = "";
  const spans = [];
  for (let i = 0; i < text.length; i += 1) {
    const span = document.createElement("span");
    span.className = "TextBox_textElement_start textElement";
    span.textContent = text[i];
    span.style.animationDelay = (i * ${CHAR_DELAY_MS}) + "ms";
    box.appendChild(span);
    spans.push(span);
  }
  return spans.length;
};
window.__readSpans = () => Array.from(document.querySelectorAll(".textElement")).map((span) => ({
  char: span.textContent,
  opacity: Number(getComputedStyle(span).opacity)
}));
</script></body></html>`);

async function resolveExecutable() {
  if (process.platform === "win32") return null;
  const status = await recorderBrowserStatus();
  if (!status.installed || !status.ok) return null;
  const manifest = JSON.parse(await fs.readFile(path.join(recorderCacheDir(), "manifest.json"), "utf8"));
  return path.join(recorderCacheDir(), manifest.executablePath);
}

// Drive N frames of the virtual clock. `burnMs` adds real CPU time per frame so
// the "slow host" profile spends far more wall time on the identical virtual
// timeline.
async function pumpFrames(page, count, { burnMs = 0 } = {}) {
  for (let i = 0; i < count; i += 1) {
    if (burnMs > 0) {
      const until = Date.now() + burnMs;
      while (Date.now() < until) { /* busy wait: simulate a slow renderer */ }
    }
    await page.evaluate((paint) => window.__galcodeTickFrame(paint), false);
  }
}

async function runScenario({ burnMs, executablePath }) {
  const browser = await launchRecorderBrowser({
    executablePath,
    mode: "realtime",
    width: 480,
    height: 270
  });
  try {
    const page = await browser.newPage();
    await installExternalFrameClock(page, FRAME_MS);
    await page.goto(PAGE, { waitUntil: "domcontentloaded", timeout: 30000 });
    // First sentence only after ~2s of virtual time.
    await pumpFrames(page, 60, { burnMs });
    await page.evaluate((text) => window.__buildText(text), FIRST_SENTENCE);
    const samples = {};
    // 0.5s into the sentence: the first characters are mid-fade while the
    // last ones have not started yet (delays are 0..600ms, fade is 1000ms).
    await pumpFrames(page, 15, { burnMs });
    samples.after1s = await page.evaluate(() => window.__readSpans());
    // 3.0s in: every character has finished (600ms delay + 1000ms fade).
    await pumpFrames(page, 75, { burnMs });
    samples.after3s = await page.evaluate(() => window.__readSpans());
    // Switch to the second sentence: a NEW batch, so it must start from 0.
    await page.evaluate((text) => window.__buildText(text), SECOND_SENTENCE);
    await pumpFrames(page, 1, { burnMs });
    samples.newBatchFirstFrame = await page.evaluate(() => window.__readSpans());
    await pumpFrames(page, 15, { burnMs });
    samples.newBatchAfter1s = await page.evaluate(() => window.__readSpans());
    // Rebuild the SAME text: identical characters, brand-new spans. The old
    // batch's virtual origin must not be inherited just because the strings
    // happen to match.
    await page.evaluate((text) => window.__buildText(text), SECOND_SENTENCE);
    await pumpFrames(page, 1, { burnMs });
    samples.rebuiltSameTextFirstFrame = await page.evaluate(() => window.__readSpans());
    await pumpFrames(page, 15, { burnMs });
    samples.rebuiltSameTextAfter1s = await page.evaluate(() => window.__readSpans());
    return samples;
  } finally {
    await closeBrowserTree(browser).catch(() => {});
  }
}

function visibleCount(spans) {
  return spans.filter((span) => span.opacity > 0.01).length;
}

describe("deterministic per-character subtitle fade", () => {
  it("shows the same characters at the same frames under fast and slow hosts", { retry: 1 }, async (t) => {
    const executablePath = await resolveExecutable();
    if (!executablePath) {
      return t.skip("pinned browser not installed/probed — run `galcode record` once first");
    }
    const fast = await runScenario({ burnMs: 0, executablePath });
    const slow = await runScenario({ burnMs: 45, executablePath });

    // Same virtual frames → same visible character count.
    expect(fast.after1s.length).toBe(FIRST_SENTENCE.length);
    expect(visibleCount(fast.after1s)).toBe(visibleCount(slow.after1s));
    expect(visibleCount(fast.after3s)).toBe(visibleCount(slow.after3s));

    // Not everything is visible after 1s, and everything is after 3s.
    expect(visibleCount(fast.after1s)).toBeGreaterThan(0);
    expect(visibleCount(fast.after1s)).toBeLessThan(FIRST_SENTENCE.length);
    expect(visibleCount(fast.after3s)).toBe(FIRST_SENTENCE.length);

    // Opacity per character matches within a small tolerance (rAF/easing
    // rounding may differ by a frame's worth, hence not pixel-exact).
    for (let i = 0; i < fast.after1s.length; i += 1) {
      expect(Math.abs(fast.after1s[i].opacity - slow.after1s[i].opacity)).toBeLessThan(0.12);
    }

    // The new sentence must NOT inherit the previous batch's start time.
    expect(visibleCount(fast.newBatchFirstFrame)).toBeLessThanOrEqual(2);
    expect(visibleCount(slow.newBatchFirstFrame)).toBeLessThanOrEqual(2);
    expect(visibleCount(fast.newBatchAfter1s)).toBe(visibleCount(slow.newBatchAfter1s));
    expect(visibleCount(fast.newBatchAfter1s)).toBeGreaterThan(0);
    expect(visibleCount(fast.newBatchAfter1s)).toBeLessThan(SECOND_SENTENCE.length);

    // Rebuilding identical text is still a new batch: the fade restarts from
    // its own origin instead of resuming the previous sentence's progress.
    expect(visibleCount(fast.rebuiltSameTextFirstFrame)).toBeLessThanOrEqual(2);
    expect(visibleCount(slow.rebuiltSameTextFirstFrame)).toBeLessThanOrEqual(2);
    expect(visibleCount(fast.rebuiltSameTextAfter1s)).toBe(
      visibleCount(slow.rebuiltSameTextAfter1s)
    );
    expect(visibleCount(fast.rebuiltSameTextAfter1s)).toBeGreaterThan(0);
    expect(visibleCount(fast.rebuiltSameTextAfter1s)).toBeLessThan(SECOND_SENTENCE.length);
  }, 180000);
});
