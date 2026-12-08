// WebGAL page preparation for recording: seed the language keys before page
// scripts run, survive the LANGUAGE SELECT screen and click through the title.
// Legacy scripts then start the Space-key auto-advancer; timing-v2 scripts
// advance through their own text/wait performs.
//
// All DOM probing goes through page.evaluate so the same helpers work in
// realtime mode and between beginFrame pumps in deterministic mode.

const TITLE_SELECTOR = ".Title_button, [class*=\"Title_button\"]";
const CANVAS_SELECTOR = "#pixiCanvas, canvas";
const LANGUAGE_CLICK_PATTERN = /简体中文|简体|中文|Chinese|CHS|日本語|English/i;
const START_CLICK_PATTERN = /开始游戏|初めから|はじめから|新游戏|继续游戏|続きから|COMMENCER|CONTINUER|开始|继续|START|CONTINUE/i;
const START_LABEL_PATTERN = /^(开始游戏|新游戏|开始|初めから|はじめから|COMMENCER|NEW GAME|START( GAME)?)$/i;
// A game theme (game/template/**/*.scss) routes styling through emotion and
// the Title_button class gets hashed away, so the class selector alone can
// miss a perfectly normal title screen — fall back to button text.
// NOTE: the title menu must be matched per-element. Matching the whole body
// text makes the "回想/LOG" dialogue buttons look like a title screen, which
// used to abort the run with "Title screen detected" mid-story.
const TITLE_TEXT_PATTERN = /^(开始游戏|初めから|はじめから|新游戏|继续游戏|続きから|COMMENCER|CONTINUER|NEW GAME|START( GAME)?)$/i;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Must be registered before page.goto: seeds WebGAL's language localStorage
// keys so the LANGUAGE SELECT screen is skipped entirely when possible.
export async function installLanguagePreset(page) {
  await page.evaluateOnNewDocument(() => {
    try {
      if (localStorage.getItem("lang") === null) localStorage.setItem("lang", "0");
      if (localStorage.getItem("language") === null) localStorage.setItem("language", "zhCn");
      if (localStorage.getItem("i18nextLng") === null) localStorage.setItem("i18nextLng", "zh-CN");
    } catch { /* storage blocked; the click path below still works */ }
  });
}

export async function bodyText(page) {
  return await page.evaluate(() => document.body?.innerText || "").catch(() => "");
}

export async function isSelectorVisible(page, selector) {
  return Boolean(await page.evaluate((quoted) => {
    const element = document.querySelector(JSON.parse(quoted));
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }, JSON.stringify(selector)).catch(() => false));
}

export async function isTitleVisible(page) {
  if (await isSelectorVisible(page, TITLE_SELECTOR)) return true;
  // A leaf-only test never fires on this engine: the elements that carry the
  // label text report a 0x0 rect, while the visible row is the emotion-hashed
  // wrapper that HAS children. Match the wrapper by exact text instead, and
  // require a real rect so the invisible text nodes are skipped.
  return Boolean(await page.evaluate((source, flags, startLabel) => {
    const re = new RegExp(source, flags);
    const start = new RegExp(startLabel, flags);
    // MyGO's title labels use three layers of text for their outline effect.
    // data-content carries the menu label once.
    if (Array.from(document.querySelectorAll("[data-content]")).some((label) =>
      start.test(label.dataset.content.trim()) && label.parentElement?.getBoundingClientRect().width > 0
    )) return true;
    return Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
      .some((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 24) return false;
        const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return re.test(text);
      });
  }, TITLE_TEXT_PATTERN.source, TITLE_TEXT_PATTERN.flags, START_LABEL_PATTERN.source).catch(() => false));
}

export async function waitForTitleMenu(page, timeoutMs, log = () => {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isTitleVisible(page)) return true;
    await sleep(250);
  }
  log("Title menu never appeared; continuing with the generic flow");
  return false;
}

export async function waitForAnySelector(page, selectors, timeoutMs, { pollMs = 250 } = {}) {  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    for (const selector of selectors) {
      if (await isSelectorVisible(page, selector)) return selector;
    }
    await sleep(pollMs);
  }
  const body = (await bodyText(page)).slice(0, 500).replace(/\s+/g, " ");
  throw new Error(`Timed out waiting for selector: ${selectors.join(" or ")}. Body: ${body}`);
}

async function clickAt(page, x, y) {
  await page.mouse.click(Math.round(x), Math.round(y)).catch(() => {});
  await sleep(120);
}

// Clicks the shortest matching visible element, with full synthetic mouse
// event dispatch (WebGAL listens on bubbling handlers, not just click).
export async function clickElementByText(page, pattern) {
  return Boolean(await page.evaluate((source, flags) => {
    const re = new RegExp(source, flags);
    const elements = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'));
    const candidates = elements
      .map((element) => {
        const text = (element.innerText || element.textContent || "").trim();
        const rect = element.getBoundingClientRect();
        return { element, text, rect };
      })
      .filter((item) => re.test(item.text) && item.rect.width > 0 && item.rect.height > 0)
      .sort((a, b) => a.text.length - b.text.length || (a.rect.width * a.rect.height) - (b.rect.width * b.rect.height));
    const target = candidates[0]?.element;
    if (!target) return false;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ["mouseover", "mousedown", "mouseup", "click"]) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
    }
    return true;
  }, pattern.source, pattern.flags).catch(() => false));
}

// The title screen stacks full-screen overlays (`.title-enter__container`,
// `.title-enter-container__center-text`, `.html-body__title-enter`) on top of
// the menu with `pointer-events: auto`. Every real `page.mouse.click()` lands
// on those overlays, so the menu button only ever receives hover — the story
// never starts and the recorder silently captures the title art instead.
// Hiding the overlays and dispatching the click inside the page fixes it.
export async function dismissTitleOverlays(page) {
  return await page.evaluate(() => {
    const selectors = [
      ".title-enter__container",
      ".title-enter-container__center-text",
      ".html-body__title-enter"
    ];
    let hidden = 0;
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        element.style.setProperty("display", "none", "important");
        element.style.setProperty("pointer-events", "none", "important");
        hidden += 1;
      }
    }
    return hidden;
  }).catch(() => 0);
}

// Start the story by clicking the menu button inside the page. A real mouse
// click cannot reach it once the overlays are gone either, because the button
// that owns the click handler is an emotion-hashed wrapper (`.css-6dl7ux`)
// whose inner text nodes report a 0x0 rect.
export async function clickTitleStartInPage(page) {
  return await page.evaluate((patternSource, patternFlags, startLabel) => {
    const re = new RegExp(patternSource, patternFlags);
    const start = new RegExp(startLabel, patternFlags);
    const label = Array.from(document.querySelectorAll("[data-content]")).find((entry) =>
      start.test(entry.dataset.content.trim()) && entry.parentElement?.getBoundingClientRect().width > 0
    );
    if (label) {
      label.click();
      return { text: label.dataset.content.trim() };
    }
    const matches = [];
    for (const element of document.querySelectorAll("button,[role=button],a,div,span")) {
      const text = (element.innerText || element.textContent || "").replace(/\s+/g, "");
      if (!text || !re.test(text)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 20) continue;
      matches.push({ element, text, rect, exact: re.test(text) && new RegExp(`^(${patternSource})$`, patternFlags).test(text) });
    }
    if (!matches.length) return null;
    // Prefer the element whose whole text IS the label (the wrapper the menu
    // renders per row); containers that merely contain the label come second,
    // and the smallest such box is the innermost clickable one.
    const exact = matches.filter((item) => item.exact && item.rect.width >= 200 && item.rect.height >= 40);
    const pool = exact.length ? exact : matches;
    // The per-row button wrapper is the exact match nearest the top (the start
    // entry is always the first row); its inner text node reports 0x0, and an
    // ancestor list container is never exact because it holds every label.
    pool.sort((a, b) => a.rect.top - b.rect.top || b.rect.width * b.rect.height - a.rect.width * a.rect.height);
    const target = pool[0];
    const { rect } = target;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      target.element.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window, button: 0, clientX: x, clientY: y
      }));
    }
    return { text: target.text.slice(0, 40), x: Math.round(x), y: Math.round(y) };
  }, START_CLICK_PATTERN.source, START_CLICK_PATTERN.flags, START_LABEL_PATTERN.source).catch(() => null);
}

// Cheap one-shot context probe: `ensureWebGLContextReady` polls for up to 20s
// and always reports "still-lost" under headless SwiftShader, which is 20s of
// the story playing before the first frame is captured.
export async function probeWebGLContext(page) {
  return await page.evaluate(() => {
    const canvas = document.getElementById("pixiCanvas");
    if (!canvas) return { status: "no-canvas" };
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return { status: "no-context" };
    return { status: gl.isContextLost() ? "lost" : "live" };
  }).catch((error) => ({ status: "error", error: String(error).slice(0, 120) }));
}

// Shrink the WebGL backbuffer without touching the layout. WebGAL lays the
// stage out at a fixed logical size (2560x1440 by default) and `#app` is
// scaled by CSS (`App.tsx` resize()), so canvas pixel density and composition
// are independent: `renderer.resolution = 0.5` renders a quarter of the
// pixels and every sprite still lands on the same logical coordinate.
//
// PIXI 6 has `autoDensity: false` by default, so `resolution` only changes the
// backbuffer; the element's intrinsic size follows it. The canvas is NOT
// stretched by CSS, so lowering the backbuffer alone would shrink the picture
// into the top-left quarter of the stage. The display size therefore has to
// be pinned back to the logical size on every resize, which is what the wrapper
// below does.
//
// `resolution` must be assigned before `resize()` recomputes `view.width` and
// `view.height`, and WebGAL calls `renderer.resize()` itself right after
// creating the app, so patching the prototype is the only way to cover both.
// The poll below stops as soon as the scale sticks; it exists because the app
// is assigned to `window.__PIXI_APP__` before its screen has a size.
//
// Shared by both deterministic drivers (beginFrame and vt-policy): the rAF
// poll runs on whichever frame clock the driver pumps.
export async function installRenderResolution(page, resolution) {
  const value = Number(resolution);
  if (!Number.isFinite(value) || value <= 0 || value >= 1) return false;
  await page.evaluateOnNewDocument((scale) => {
    // PIXI 6 has `autoDensity: false`, so `resolution` only changes the
    // backbuffer and the element's intrinsic size follows it. The stage is not
    // CSS-stretched, so the display size has to be pinned back to the logical
    // size after every resize or the picture collapses into the top-left
    // quarter. Patch `Renderer.prototype.resize` instead of trapping
    // `window.__PIXI_APP__`: WebGAL creates the app before any hook can observe
    // the assignment, and the prototype patch covers every renderer instance.
    const patchRenderer = () => {
      const Renderer = window.PIXI?.Renderer;
      const proto = Renderer?.prototype;
      if (!proto || typeof proto.resize !== "function") return false;
      if (proto.__galcodeResolutionPatched === scale) return true;
      const originalResize = proto.resize;
      proto.__galcodeResolutionPatched = scale;
      proto.resize = function (width, height, ...rest) {
        this.resolution = scale;
        const result = originalResize.call(this, width, height, ...rest);
        const view = this.view;
        if (view?.style) {
          view.style.width = `${width}px`;
          view.style.height = `${height}px`;
        }
        return result;
      };
      return true;
    };
    const applyNow = () => {
      const renderer = window.__PIXI_APP__?.renderer;
      if (!renderer) return false;
      const logicalWidth = renderer.screen?.width || 0;
      const logicalHeight = renderer.screen?.height || 0;
      if (!logicalWidth || !logicalHeight) return false;
      if (renderer.resolution === scale) return true;
      renderer.resize(logicalWidth, logicalHeight);
      return renderer.resolution === scale;
    };
    const tick = () => {
      patchRenderer();
      if (applyNow()) return;
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
      else setTimeout(tick, 50);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(tick);
    else setTimeout(tick, 50);
    window.__galcodeApplyRenderResolution = () => {
      patchRenderer();
      return applyNow();
    };
  }, value);
  return true;
}

export async function watchWebGLStage(page) {
  await page.evaluate(() => {
    document.addEventListener("webglcontextlost", (event) => {
      if (event.target.id === "pixiCanvas") window.__galcodeStageContextLost = true;
    }, true);
  });
  await assertWebGLStage(page);
}

export async function assertWebGLStage(page) {
  const lost = await page.evaluate(() => {
    const canvas = document.getElementById("pixiCanvas");
    const renderer = window.__PIXI_APP__?.renderer || window.PIXIapp?.currentApp?.renderer;
    const gl = renderer?.view === canvas ? renderer.gl : null;
    return window.__galcodeStageContextLost === true || gl?.isContextLost() === true;
  });
  if (lost) {
    throw new Error("The WebGAL stage lost its WebGL context. Recording stopped.");
  }
}

// The stage is a `<canvas id="pixiCanvas">` stacked directly above the DOM
// background layer `#ebg`. Under headless SwiftShader the WebGL context is lost
// for good (see ensureWebGLContextReady) and a context-lost canvas paints
// opaque white, covering the real background. WebGAL keeps a second, DOM-only
// copy of the background: `setEbg()` writes `#ebg.style.backgroundImage`, which
// does not need WebGL at all. Reveal it and drop the dead canvas.
export async function activateDomStage(page, { log = () => {} } = {}) {
  const result = await page.evaluate(() => {
    const canvas = document.getElementById("pixiCanvas");
    const app = document.querySelector(".App");
    const ebg = document.getElementById("ebg");
    const overlay = document.getElementById("ebgOverlay");
    if (!ebg) return { ok: false, reason: "no #ebg layer" };
    if (app) app.style.background = "transparent";
    // `#ebg` ships with `filter: blur(50px)` for the soft edge-of-screen glow;
    // at full strength it smears the whole background into a flat wash.
    ebg.style.setProperty("filter", "none", "important");
    ebg.style.setProperty("background-size", "cover", "important");
    ebg.style.setProperty("background-position", "center", "important");
    if (overlay) overlay.style.setProperty("opacity", "0", "important");
    let canvasHidden = false;
    if (canvas) {
      const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
      const lost = !gl || (typeof gl.isContextLost === "function" && gl.isContextLost());
      if (lost) {
        canvas.style.setProperty("display", "none", "important");
        canvasHidden = true;
      }
    }
    return { ok: true, canvasHidden, bg: ebg.style.backgroundImage.slice(0, 120) };
  }).catch((error) => ({ ok: false, reason: String(error).slice(0, 160) }));
  if (!result?.ok) log(`DOM stage fallback skipped: ${result?.reason || "unknown"}`);
  else if (result.canvasHidden) log("WebGL canvas is dead; switched to the DOM background layer");
  return result;
}

// Keep `#ebg` in sync while the story advances: `setEbg()` only runs while the
// stage state changes, and it bails out early once pixi is gone. Re-applying
// the value WebGAL already stored costs nothing and keeps re-renders honest.
export async function syncDomBackground(page) {
  return await page.evaluate(() => {
    const ebg = document.getElementById("ebg");
    if (!ebg) return null;
    const current = ebg.style.backgroundImage || "";
    if (!current || current === "none") return null;
    ebg.style.setProperty("background-image", current, "important");
    return current.slice(0, 120);
  }).catch(() => null);
}

async function getTitleStartButtonCenter(page) {
  return await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("[class]"))
      .filter((element) => {
        const className = String(element.className || "");
        return className.includes("Title_button")
          && !className.includes("Title_buttonList")
          && !className.includes("Title_button_text")
          && !className.includes("Title_button_disabled");
      })
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter((item) => item.rect.width > 0 && item.rect.height > 0)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const target = buttons[0]?.element;
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  }).catch(() => null);
}

export async function ensureLanguageSelected(page, { width, height, log = () => {} } = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const text = await bodyText(page);
    if (!/LANGUAGE SELECT|语言选择|Language Select/i.test(text)) return;
    const clicked = await clickElementByText(page, LANGUAGE_CLICK_PATTERN);
    if (!clicked) await clickAt(page, width * 0.11, height * 0.55);
    log("Selected language from WebGAL language screen");
    await sleep(1000);
  }
  // Last resort: force the language keys and reload.
  const forced = await page.evaluate(() => {
    try {
      localStorage.setItem("lang", localStorage.getItem("lang") || "0");
      localStorage.setItem("language", localStorage.getItem("language") || "zhCn");
      localStorage.setItem("i18nextLng", localStorage.getItem("i18nextLng") || "zh-CN");
      location.reload();
      return true;
    } catch {
      return false;
    }
  }).catch(() => false);
  if (forced) {
    log("Forced default WebGAL language in localStorage");
    await sleep(1500);
  }
}

// Pixi's isWebGLSupported() probe creates throwaway canvases and calls
// loseContext() on them. Under headless SwiftShader the real #pixiCanvas can
// lose its context in the same window; Pixi's ContextSystem restores it via
// WEBGL_lose_context, but that restore is asynchronous. Recording before the
// restore lands captures a permanently blank (white) frame — the story runs,
// the dialogue advances, only the stage is empty. Wait for a live context and
// nudge a restore when it is still lost, so the first frame is always real.
export async function ensureWebGLContextReady(page, log = () => {}, timeoutMs = 20000) {
  const result = await page.evaluate(async (timeout) => {
    const app = window.__PIXI_APP__;
    const gl = app?.renderer?.gl;
    if (!gl) return { status: 'no-renderer' };
    const canvas = app.renderer.view;
    const started = Date.now();
    const waitLive = () => new Promise((resolve) => {
      const poll = () => {
        if (!gl.isContextLost()) return resolve(true);
        if (Date.now() - started > timeout) return resolve(false);
        setTimeout(poll, 200);
      };
      poll();
    });
    if (await waitLive()) return { status: 'live', ms: Date.now() - started };
    const ext = gl.getExtension('WEBGL_lose_context') || app.renderer.context?.extensions?.loseContext;
    if (ext) {
      const onRestored = new Promise((resolve) => canvas.addEventListener('webglcontextrestored', () => resolve(true), { once: true }));
      try { ext.restoreContext(); } catch { /* already restoring */ }
      await Promise.race([onRestored, new Promise((r) => setTimeout(() => r(false), 4000))]);
    }
    const live = await waitLive();
    return { status: live ? 'restored' : 'still-lost', ms: Date.now() - started, hadExtension: Boolean(ext) };
  }, timeoutMs).catch((err) => ({ status: 'probe-failed', error: String(err).slice(0, 160) }));
  if (result?.status && result.status !== 'live') log(`WebGL context: ${JSON.stringify(result)}`);
  return result;
}

// Wait until the DOM background layer actually carries artwork. The first
// captured frames are blank-white otherwise (~4 frames at 30fps): the canvas is
// already hidden but #ebg has not been painted by WebGAL yet.
export async function waitForDomBackground(page, timeoutMs = 8000, log = () => {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ready = await page.evaluate(() => {
      const el = document.getElementById('ebg');
      if (!el) return false;
      const bg = getComputedStyle(el).backgroundImage || '';
      return bg.includes('url(') && !el.classList.contains('hidden');
    }).catch(() => false);
    if (ready) return true;
    await sleep(120);
  }
  log(`DOM background still empty after ${timeoutMs} ms`);
  return false;
}

// Full title/language bypass + auto-advance, WebGAL-proven sequence.
export async function prepareWebGALPage(page, {
  width,
  height,
  startDelayMs = 1500,
  sceneDelayMs = 8000,
  noAutoplay = false,
  autoAdvanceIntervalMs = 4000,
  log = () => {}
} = {}) {
  await sleep(500);
  if (noAutoplay) {
    await sleep(startDelayMs);
    return;
  }

  // A real WebGAL build always mounts these; a plain page (the no-orphans test
  // records a bare data: URL) never will. Probe before spending clicks/sleeps
  // on a landing overlay that does not exist — this used to cost 30s+ here.
  const isWebGAL = await page.evaluate(() =>
    Boolean(document.querySelector('#ebg, .App, #pixiCanvas, .html-body__title-enter'))
  ).catch(() => true);

  await ensureLanguageSelected(page, { width, height, log });

  if (!isWebGAL) {
    log("No WebGAL root elements on this page; skipping the title bypass");
    if (autoAdvanceIntervalMs > 0) await startAutoAdvance(page, autoAdvanceIntervalMs, log);
    await sleep(Math.min(sceneDelayMs, 500));
    await sleep(startDelayMs);
    return;
  }

  await clickAt(page, width / 2, height / 2);

  // Wait for the landing overlay to fade and the real title menu to appear.
  // `#pixiCanvas` exists long before the story starts, so the old
  // `waitForAnySelector([TITLE, CANVAS])` returned immediately and the run
  // recorded the title menu (or a blank stage) instead of the story.
  // Click through the "PRESS THE SCREEN TO START" landing overlay first: on
  // this engine the title menu only mounts after a click, so waiting for it
  // before clicking burned the full timeout every run.
  for (let attempt = 0; attempt < 3 && !(await isTitleVisible(page)); attempt += 1) {
    await clickAt(page, width / 2, height / 2);
    await sleep(800);
  }

  // Short timeout: a real WebGAL menu is up within ~1s of the landing click,
  // and a non-WebGAL page (the no-orphans test records a plain data: URL) is
  // never going to show one — waiting 30s there stalled the whole run.
  const onTitleMenu = await waitForTitleMenu(page, 5000, log);

  if (!onTitleMenu && !(await isTitleVisible(page))) {
    log("No WebGAL title menu on this page; skipping the title bypass");
    const stage = await probeWebGLContext(page);
    log(`WebGL context: ${JSON.stringify(stage)}`);
    await activateDomStage(page, { log });
    if (autoAdvanceIntervalMs > 0) await startAutoAdvance(page, autoAdvanceIntervalMs, log);
    await sleep(Math.min(sceneDelayMs, 500));
    await activateDomStage(page, { log });
    await sleep(startDelayMs);
    return;
  }

  // Click "开始游戏". The title overlays swallow real mouse clicks, so this
  // goes through the page: hide the overlays first, then dispatch the click on
  // the element that actually carries onClick.
  let started = false;
  for (let attempt = 0; attempt < 6 && !started; attempt += 1) {
    // The menu fades in over ~1s; dispatching into the fade lands on a wrapper
    // React has not bound onClick to yet, so the click is silently dropped.
    // Pay this only on the first attempt — later ones are error retries.
    if (attempt === 0) await sleep(1200);
    const hidden = await dismissTitleOverlays(page);
    const clicked = await clickTitleStartInPage(page);
    if (!clicked) {
      const startButton = await getTitleStartButtonCenter(page);
      if (startButton) await clickAt(page, startButton.x, startButton.y);
      else if (!(await clickElementByText(page, START_CLICK_PATTERN))) await clickAt(page, width * 0.095, height * 0.26);
    } else if (attempt === 0) {
      log(`Dismissed ${hidden} title overlay(s); clicked "${clicked.text}" in page`);
    }
    await sleep(attempt === 0 ? 1500 : 600);
    started = !(await isTitleVisible(page));
    if (!started) log(`Title menu still visible after start click (attempt ${attempt + 1})`);
  }
  if (!started) {
    const body = (await bodyText(page)).slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`Could not leave the WebGAL title menu after 6 attempts. Body: ${body}`);
  }
  log("Entered the story from the title menu");

  await waitForAnySelector(page, [CANVAS_SELECTOR], 30000);
  // The context probe costs ~24s of polling on this engine and it is pointless:
  // every attempt ends "still-lost" and the story advances during the wait
  // (WebGAL even falls back to the title menu and clears #ebg). Ask once, and
  // switch to the DOM stage immediately when it is gone.
  const webgl = await probeWebGLContext(page);
  log(`WebGL context: ${JSON.stringify(webgl)}`);
  // A context-lost canvas paints opaque white over the stage; WebGAL's DOM
  // background layer `#ebg` still has the artwork, so fall back to it.
  await activateDomStage(page, { log });
  await waitForDomBackground(page, 8000, log);

  if (autoAdvanceIntervalMs > 0) await startAutoAdvance(page, autoAdvanceIntervalMs, log);
  await sleep(sceneDelayMs);
  // Re-apply after the first lines have played: the stage state changes once
  // per dialogue line and each change can re-show the dead canvas.
  await activateDomStage(page, { log });
  await sleep(startDelayMs);
}

// Space every ~4s, dispatched as synthetic key events on document — this is
// what WebGAL's dialogue advance handler listens to (proven in the Electron
// recorder; CDP-level keyboard.press does not reach it as reliably).
export async function startAutoAdvance(page, intervalMs = 4000, log = () => {}) {
  await page.evaluate((interval) => {
    function sendKey() {
      const make = (type) => {
        const event = new KeyboardEvent(type, { key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true });
        try { Object.defineProperty(event, "keyCode", { get: () => 32 }); } catch { /* ignore */ }
        try { Object.defineProperty(event, "which", { get: () => 32 }); } catch { /* ignore */ }
        return event;
      };
      document.dispatchEvent(make("keydown"));
      document.dispatchEvent(make("keyup"));
    }
    window.__galcodeAutoInterval = setInterval(sendKey, interval);
  }, autoAdvanceIntervalMsValue(intervalMs)).catch(() => {});
  log(`Auto-advance: Space every ${intervalMs} ms`);
}

function autoAdvanceIntervalMsValue(intervalMs) {
  return Math.max(250, Number(intervalMs) || 4000);
}

// Deterministic-mode advancer: driven by rAF so it follows the virtual frame
// clock under HeadlessExperimental.beginFrame, not the wall clock. advanceEvery
// is counted in frames (e.g. 4s * fps).
export async function startVirtualAutoAdvance(page, advanceEveryFrames) {
  await page.evaluate((every) => {
    function sendKey() {
      const make = (type) => new KeyboardEvent(type, { key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true });
      document.dispatchEvent(make("keydown"));
      document.dispatchEvent(make("keyup"));
    }
    window.__galcodeRafTicks = window.__galcodeRafTicks || 0;
    window.__galcodeVirtualAdvances = window.__galcodeVirtualAdvances || 0;
    const step = () => {
      window.__galcodeRafTicks += 1;
      if (window.__galcodeRafTicks % every === 0) {
        window.__galcodeVirtualAdvances += 1;
        sendKey();
      }
      window.__galcodeVirtualAdvancer = requestAnimationFrame(step);
    };
    if (!window.__galcodeVirtualAdvancer) window.__galcodeVirtualAdvancer = requestAnimationFrame(step);
  }, Math.max(1, Math.round(advanceEveryFrames))).catch(() => {});
}

export async function readVirtualClock(page) {
  return await page.evaluate(() => ({
    virtualMs: window.__galcodeVirtualNow?.() || 0,
    rafTicks: window.__galcodeRafTicks || 0,
    advances: window.__galcodeVirtualAdvances || 0
  })).catch(() => ({ virtualMs: 0, rafTicks: 0, advances: 0 }));
}

export async function setVirtualClockScale(page, scale) {
  await page.evaluate((value) => {
    window.__galcodeSetClockScale?.(value);
  }, scale);
}

// Virtual-clock advancer driven by the page's (virtualized) performance.now —
// for the vt-policy driver, where rAF ticks at a fixed 60Hz of virtual time
// regardless of the recording fps, so tick counting would run 2x fast at 30fps.
export async function startVirtualAutoAdvanceTime(page, intervalMs) {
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
    if (!window.__galcodeVirtualAdvancerTime) {
      window.__galcodeVirtualAdvancerTime = true;
      window.requestAnimationFrame(step);
    }
  }, Math.max(250, Number(intervalMs) || 4000)).catch(() => {});
}

// Authoritative runtime check: the moc3 format version the page's
// live2dcubismcore.min.js actually supports (null = core not loaded).
export async function probePageCubismCore(page) {
  return await page.evaluate(() => {
    try {
      const version = window.Live2DCubismCore?.Version;
      return typeof version?.csmGetLatestMocVersion === "function" ? version.csmGetLatestMocVersion() : null;
    } catch {
      return null;
    }
  }).catch(() => null);
}

// Unified virtual clock for deterministic (beginFrame) mode.
//
// Measured on chrome-headless-shell 155: HeadlessExperimental.beginFrame
// controls WHEN rAF fires (one callback per frame), but the rAF timestamp,
// performance.now, Date.now and DOM timers all stay on the WALL clock. Under
// software rendering a frame takes far longer than 1/fps wall time, so
// wall-clocked animation (PIXI ticker's rAF-timestamp deltaMS; pixi-live2d-
// display's performance.now motion/fade stamps) plays several times too fast.
// Emulation.setVirtualTimePolicy was probed too: it virtualizes
// performance.now/Date.now/timers but NOT the rAF timestamp — still broken.
//
// So deterministic mode owns the clock in-page: one rAF hook (installed before
// any page script, re-registered first each frame) counts frames; every frame
// advances the virtual clock by exactly frameMs, and rAF timestamps /
// performance.now / Date.now / setTimeout / setInterval all read from it.
export async function installVirtualClock(page, frameMs) {
  await page.evaluateOnNewDocument((frameMs) => {
    const realPerformanceNow = performance.now.bind(performance);
    const realDateNow = Date.now.bind(Date);
    const realRaf = window.requestAnimationFrame.bind(window);
    const realCancelRaf = window.cancelAnimationFrame?.bind(window);
    const perfBase = realPerformanceNow();
    const dateBase = realDateNow();

    let frames = 0;
    let virtualMs = 0;
    let clockScale = 1;
    let nextTimerId = 1;
    const timers = new Map();

    performance.now = () => perfBase + virtualMs;
    Date.now = () => dateBase + virtualMs;
    window.__galcodeVirtualNow = () => virtualMs;
    window.__galcodeSetClockScale = (value) => { clockScale = value > 0 ? 1 : 0; };

    // rAF still fires once per beginFrame; only the timestamp argument is
    // replaced with the virtual frame time.
    window.requestAnimationFrame = (callback) => realRaf(() => callback(perfBase + virtualMs));
    if (realCancelRaf) window.cancelAnimationFrame = (id) => realCancelRaf(id);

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

    function tick() {
      frames += clockScale;
      virtualMs = frames * frameMs;
      if (clockScale > 0) {
        // Snapshot semantics: timers scheduled by callbacks during this pass
        // fire on a later frame, so a setTimeout(fn, 0) chain cannot starve a
        // frame. Sub-frame intervals are quantized to frame boundaries.
        for (const [id, timer] of [...timers]) {
          if (timer.due > virtualMs) continue;
          try {
            timer.fn(...timer.args);
          } catch (error) {
            console.error("[galcode virtual clock] timer callback failed:", error);
          }
          if (timer.interval) {
            timer.due += timer.interval;
            if (timer.due <= virtualMs) timer.due = virtualMs + timer.interval;
          } else {
            timers.delete(id);
          }
        }
      }
      realRaf(tick);
    }
    realRaf(tick);
  }, frameMs);
}
