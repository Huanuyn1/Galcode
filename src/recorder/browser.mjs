import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { install as installBrowser, computeExecutablePath, detectBrowserPlatform, Browser as BrowserKind } from "@puppeteer/browsers";
import puppeteer from "puppeteer-core";
import { killChildTree } from "../proc.mjs";
import { turnipBackendArgs, turnipBackendEnv, turnipBackendAvailable, isHardwareRenderer } from "./turnip.mjs";

// Browser runtime management for `galcode record` (issue-#2 lessons applied):
// "installed" means three things, not one — a manifest of the binary AND its
// key resource files must check out, and the binary must pass a live
// capability probe (launch, assert CDP HeadlessExperimental.beginFrame, close).
// Any failure triggers the repair path: wipe and re-download once.

// Pinned chrome-headless-shell build (Chrome for Testing stable). Revisions
// 117–120 crash for offscreen/headless capture workloads; never pin those.
export const RECORDER_BROWSER_KIND = BrowserKind.CHROMEHEADLESSSHELL;
export const PINNED_CHROME_BUILD = "155.0.8059.39";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST_NAME = "manifest.json";

// Bump when the capability probe starts checking something new, so installs
// probed by an older probe get re-checked once instead of being trusted.
// v2 adds the WebGL rasterization check that catches a dead SwiftShader.
const PROBE_VERSION = 2;

export function resolveRecorderBrowserUrl(flags = {}, env = process.env) {
  const value = flags.browserUrl ?? env.GALCODE_RECORD_BROWSER_URL;
  if (!value) return "";
  const match = typeof value === "string" && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/i.exec(value);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) {
    throw new Error("Set --browser-url to a local Chrome DevTools HTTP endpoint, for example http://127.0.0.1:9222.");
  }
  return `http://${match[1].toLowerCase()}:${port}`;
}

export async function connectRecorderBrowser(browserUrl) {
  try {
    return await puppeteer.connect({ browserURL: browserUrl, defaultViewport: null, protocolTimeout: 30000 });
  } catch (error) {
    throw new Error(`Could not connect to Chrome DevTools at ${browserUrl}. Open Chrome and check the adb forward or local debugging port. ${error.message}`, { cause: error });
  }
}

// Android Chrome can immediately destroy pages created in Puppeteer's default
// incognito BrowserContext (observed as "Page.bringToFront: Target closed").
// Create recorder tabs in the browser's persistent default context instead.
export async function createRecorderPage(browser) {
  const context = typeof browser.defaultBrowserContext === "function" ? browser.defaultBrowserContext() : null;
  if (context && typeof context.newPage === "function") return context.newPage();
  return browser.newPage();
}

// Test the full route, including a draw call and the pixels returned by CDP.
// A WebGL context that can only clear the framebuffer is insufficient.
// True when the selected backend is supposed to end up on real hardware.
// Only the Turnip path makes that promise; every other backend is software.
export function backendRequiresHardware(env = process.env) {
  return turnipRequested(env);
}

// Cheap renderer-string read (no draw, no screenshot). The Turnip path uses
// this to prove ANGLE really landed on Adreno: every launch flag can be correct
// while the GPU process still silently degrades to SwiftShader, and a recording
// that looks fine at 10x the cost is worse than a loud failure.
export async function readRecorderRenderer(browser) {
  const page = await createRecorderPage(browser);
  try {
    return await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
      if (!gl) return "";
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      return gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    });
  } finally {
    await page.close().catch(() => {});
  }
}

export async function probeRecorderRaster(browser) {
  const page = await createRecorderPage(browser);
  try {
    await page.bringToFront();
    await page.setViewport({ width: 128, height: 128, deviceScaleFactor: 1 });
    await page.setContent('<body style="margin:0"><canvas width="128" height="128"></canvas>');
    const renderer = await page.evaluate(() => {
      const gl = document.querySelector("canvas").getContext("webgl", { preserveDrawingBuffer: true });
      if (!gl) throw new Error("could not create a WebGL context");
      const shader = (type, source) => {
        const value = gl.createShader(type);
        gl.shaderSource(value, source);
        gl.compileShader(value);
        return value;
      };
      const program = gl.createProgram();
      gl.attachShader(program, shader(gl.VERTEX_SHADER, "attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}"));
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "precision mediump float; void main(){gl_FragColor=vec4(0.,0.75,0.25,1.);}"));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("could not link the WebGL test program");
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, "p");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const pixel = new Uint8Array(4);
      gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (gl.isContextLost() || pixel[1] < 180 || pixel[2] < 55) {
        throw new Error("WebGL could not rasterize the test triangle");
      }
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      return gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    });
    const data = await page.screenshot({ type: "png", encoding: "base64", captureBeyondViewport: false });
    const captured = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(image, 0, 0);
      const [red, green, blue, alpha] = ctx.getImageData(64, 64, 1, 1).data;
      return red < 10 && green >= 180 && blue >= 55 && blue <= 80 && alpha === 255;
    }, data);
    if (!captured) throw new Error("the WebGL test triangle is missing from the captured frame");
    return renderer;
  } catch (error) {
    throw new Error(`Chrome WebGL capture test failed: ${error.message}. Keep the recording tab in the foreground.`, { cause: error });
  } finally {
    await page.close().catch(() => {});
  }
}

export function recorderCacheDir(root = DEFAULT_REPO_ROOT) {
  return path.join(root, ".galcode", "browser");
}

function manifestPath(cacheDir) {
  return path.join(cacheDir, MANIFEST_NAME);
}

function gpuPreference(env = process.env) {
  return gpuOverride || String(env.GALCODE_GPU || "auto").toLowerCase();
}

// `GALCODE_GPU=turnip` selects the Android hardware path (KGSL + Turnip Vulkan).
// It is never chosen automatically: a working-looking Turnip install can still
// fall back to SwiftShader inside ANGLE, so the caller opts in and the renderer
// string is verified after launch instead of assumed.
function turnipRequested(env = process.env) {
  return gpuPreference(env) === "turnip";
}

// Recording can discover mid-run that the bundled SwiftShader rasterizer is
// unusable on this host (context lost on the first draw, or the GPU process
// dies). `setGpuPreference("mesa")` flips the next launch onto the Mesa
// backend without mutating process.env, so the fallback stays in-process.
let gpuOverride = null;

export function setGpuPreference(value) {
  gpuOverride = value ? String(value).toLowerCase() : null;
}

export function currentGpuPreference() {
  return gpuPreference();
}

// True when the host has a system EGL/GL stack we can hand to ANGLE. The
// recorder only reaches for it as a fallback, so a cheap file check is enough:
// a missing libEGL means Chrome would fail to load the GL backend anyway.
export function mesaBackendAvailable(platform = process.platform) {
  if (platform !== "linux") return false;
  const candidates = [
    "/usr/lib/aarch64-linux-gnu/libEGL.so.1",
    "/usr/lib/x86_64-linux-gnu/libEGL.so.1",
    "/usr/lib/arm-linux-gnueabihf/libEGL.so.1",
    "/usr/lib64/libEGL.so.1",
    "/usr/lib/libEGL.so.1"
  ];
  if (candidates.some((candidate) => fssync.existsSync(candidate))) return true;
  // glvnd hosts keep the vendor JSON instead of the unversioned symlink.
  return fssync.existsSync("/usr/share/glvnd/egl_vendor.d");
}

// `GALCODE_GPU=mesa` routes ANGLE at the system Mesa/llvmpipe stack instead of
// the bundled SwiftShader. This is the only WebGL backend that survives on
// hosts where SwiftShader's rasterizer SIGSEGVs (seen on aarch64 proot) or
// where Chrome's bundled seccomp/namespace setup blocks it.
//
// `--use-angle=gl-egl` works without an X server (EGL surfaceless), while
// `--use-angle=gl` needs GLX and therefore DISPLAY. `--disable-gpu-compositing`
// keeps the final composite on the CPU: llvmpipe loses the context during the
// compositor pass even when page-level GL calls succeed.
export function mesaBackendArgs(env = process.env) {
  const extra = String(env.GALCODE_MESA_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
  return [
    "--use-gl=angle",
    "--use-angle=gl-egl",
    "--ignore-gpu-blocklist",
    "--disable-gpu-compositing",
    ...extra
  ];
}

// llvmpipe's LLVM JIT emits aarch64 SVE instructions for the `index` node even
// when the CPU (or the proot-exposed HWCAP) cannot execute them, which kills
// the GPU process with SIGILL. Disabling the LLVM optimization passes
// (`GALLIVM_PERF=nopt`) keeps the driver on baseline NEON and is the difference
// between a 3-frame crash and a full recording.
export function mesaBackendEnv(env = process.env) {
  if (gpuPreference(env) !== "mesa") return null;
  return { ...env, LIBGL_ALWAYS_SOFTWARE: "1", GALLIVM_PERF: "nopt" };
}

function realtimeAccelerationArgs(env = process.env, platform = process.platform) {
  const preference = gpuPreference(env);
  if (["swiftshader", "software", "off", "mesa", "turnip"].includes(preference)) return [];
  if (preference === "metal" || (preference === "auto" && platform === "darwin")) {
    return ["--use-angle=metal", "--enable-gpu"];
  }
  return [];
}

// Base launch flags shared by realtime and deterministic recording. These are
// the WebGAL-proven Electron switches ported to plain Chromium.
function baseLaunchArgs({ width, height, acceleration = true }) {
  const turnip = turnipRequested();
  const mesa = gpuPreference() === "mesa";
  return [
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--autoplay-policy=no-user-gesture-required",
    "--force-device-scale-factor=1",
    ...(turnip ? turnipBackendArgs() : mesa ? mesaBackendArgs() : ["--enable-unsafe-swiftshader"]),
    ...(acceleration ? realtimeAccelerationArgs() : []),
    `--window-size=${width},${height}`,
    "--hide-scrollbars"
  ];
}

// --deterministic mode: compositor only produces frames when we issue
// HeadlessExperimental.beginFrame, so rAF/PIXI follow the virtual frame clock.
export function deterministicLaunchArgs() {
  return [
    "--deterministic-mode",
    "--enable-begin-frame-control",
    "--run-all-compositor-stages-before-draw",
    "--disable-threaded-animation",
    "--disable-threaded-scrolling",
    "--disable-checker-imaging",
    "--disable-image-animation-resync",
    "--enable-surface-synchronization"
  ];
}

export function launchArgsForMode(mode, { width, height, acceleration = true } = {}) {
  const base = baseLaunchArgs({
    width: width || 1280,
    height: height || 720,
    acceleration: mode === "realtime" && acceleration
  });
  return mode === "deterministic" ? [...base, ...deterministicLaunchArgs()] : base;
}

async function defaultLaunch(executablePath, args, { noSandbox = false } = {}) {
  const backendEnv = turnipRequested() ? turnipBackendEnv() : mesaBackendEnv();
  const launchOptions = {
    executablePath,
    headless: "shell",
    args: noSandbox ? [...args, "--no-sandbox", "--disable-setuid-sandbox"] : args,
    defaultViewport: null,
    protocolTimeout: 300000,
    ...(backendEnv ? { env: backendEnv } : {})
  };
  try {
    return await puppeteer.launch(launchOptions);
  } catch (error) {
    // Container/CI environments often lack user namespaces; retry sandboxless.
    if (noSandbox) throw error;
    if (!/sandbox|namespace|Operation not permitted|Seccomp/i.test(String(error?.message || error))) throw error;
    return await defaultLaunch(executablePath, args, { noSandbox: true });
  }
}

// Some sandboxes (e.g. a host-level seccomp wrapper around the whole agent
// process) let chrome LAUNCH but kill it seconds later ("Target closed" /
// "Session closed" at the first CDP command). Launch-time retry never sees
// that — so the probe retries sandboxless on ANY failure and reports which
// mode survived, and the manifest remembers it for future launches.
//
// beginFrame alone is not enough: a browser can pass it and still have a dead
// WebGL context (SwiftShader's rasterizer dies on the first draw on some
// aarch64 hosts). The probe therefore also rasterizes a triangle, so a broken
// GPU backend fails the probe and triggers the Mesa fallback below.
async function probeWebGLCapability(browser) {
  const page = await createRecorderPage(browser);
  try {
    await page.setViewport({ width: 128, height: 128, deviceScaleFactor: 1 });
    await page.setContent('<body style="margin:0"><canvas width="128" height="128"></canvas></body>');
    return await page.evaluate(() => {
      const gl = document.querySelector("canvas").getContext("webgl", { preserveDrawingBuffer: true });
      if (!gl) return { ok: false, reason: "no WebGL context" };
      const shader = (type, source) => {
        const value = gl.createShader(type);
        gl.shaderSource(value, source);
        gl.compileShader(value);
        return value;
      };
      const program = gl.createProgram();
      gl.attachShader(program, shader(gl.VERTEX_SHADER, "attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}"));
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "precision mediump float; void main(){gl_FragColor=vec4(0.,0.75,0.25,1.);}"));
      gl.linkProgram(program);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, "p");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const pixel = new Uint8Array(4);
      gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
      if (gl.isContextLost()) return { ok: false, reason: `context lost (${renderer})` };
      if (pixel[1] < 180) return { ok: false, reason: `no raster output (${renderer})` };
      return { ok: true, renderer };
    });
  } finally {
    await page.close().catch(() => {});
  }
}

export async function probeBrowserCapabilities(executablePath, { launchImpl } = {}) {
  const launch = launchImpl || defaultLaunch;
  let firstError = null;
  for (const noSandbox of [false, true]) {
    let browser;
    try {
      browser = await launch(executablePath, launchArgsForMode("deterministic", {}), { noSandbox });
      const page = await createRecorderPage(browser);
      const session = await page.createCDPSession();
      await session.send("HeadlessExperimental.beginFrame", { noDisplayUpdates: true });
      // A probe that cannot even run (tab crashed, CDP session died) proves
      // NOTHING about rasterization. Treating it as "skipped but OK" would
      // wave a dead GPU backend through and record a white video — the exact
      // failure this probe exists to prevent. Fail it as a backend problem so
      // the Mesa fallback engages instead.
      const webgl = await probeWebGLCapability(browser).catch((error) => ({
        ok: false,
        reason: `raster probe could not run: ${String(error?.message || error)}`
      }));
      if (webgl.ok === false) {
        const error = new Error(`WebGL is not usable: ${webgl.reason}`);
        // Tag it: a dead rasterizer means "try another GPU backend", not
        // "this download is corrupt" — repairing would just re-download 274 MB.
        error.gpuBackendFailure = true;
        throw error;
      }
      return { ok: true, noSandbox, renderer: webgl.renderer };
    } catch (error) {
      firstError = firstError ?? error;
    } finally {
      await closeBrowserTree(browser);
    }
  }
  return { ok: false, error: String(firstError?.message || firstError), noSandbox: true, gpuBackendFailure: Boolean(firstError?.gpuBackendFailure) };
}

export async function launchRecorderBrowser({ executablePath, mode = "realtime", width, height, launchImpl, noSandbox = false }) {
  const launch = launchImpl || defaultLaunch;
  try {
    return await launch(executablePath, launchArgsForMode(mode, { width, height }), { noSandbox });
  } catch (error) {
    if (mode !== "realtime" || realtimeAccelerationArgs().length === 0) throw error;
    return await launch(executablePath, launchArgsForMode(mode, { width, height, acceleration: false }), { noSandbox });
  }
}
// spawns chrome detached on POSIX and kills the process group on close(); the
// killChildTree fallback covers a wedged renderer that ignores close().
export async function closeBrowserTree(browser, { graceMs = 5000 } = {}) {
  if (!browser) return;
  const proc = typeof browser.process === "function" ? browser.process() : null;
  let timer;
  try {
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    killChildTree(proc, "SIGKILL");
  }
}

// Live capability probe lives above (with the sandbox self-healing logic).

async function walkFiles(dir, base = dir, out = {}) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(full, base, out);
    else if (entry.isFile()) out[path.relative(base, full)] = (await fs.stat(full)).size;
  }
  return out;
}

async function readManifest(cacheDir) {
  try {
    return JSON.parse(await fs.readFile(manifestPath(cacheDir), "utf8"));
  } catch {
    return null;
  }
}

async function writeManifest(cacheDir, manifest) {
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(manifestPath(cacheDir), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

// Integrity = manifest exists, executable exists, and every recorded file
// (binary + key resources) is present with its recorded size.
export async function checkInstallIntegrity(cacheDir, manifest) {
  manifest = manifest ?? await readManifest(cacheDir);
  if (!manifest || !manifest.executablePath || !manifest.files) {
    return { ok: false, reason: "no-manifest", missing: [] };
  }
  const executablePath = path.join(cacheDir, manifest.executablePath);
  if (!fssync.existsSync(executablePath)) {
    return { ok: false, reason: "executable-missing", missing: [manifest.executablePath] };
  }
  const missing = [];
  const mismatched = [];
  for (const [rel, size] of Object.entries(manifest.files)) {
    const stat = fssync.statSync(path.join(cacheDir, rel), { throwIfNoEntry: false });
    if (!stat) missing.push(rel);
    else if (stat.size !== size) mismatched.push(rel);
  }
  if (missing.length || mismatched.length) return { ok: false, reason: "files-corrupt", missing, mismatched };
  return { ok: true, executablePath };
}

async function downloadBrowser(cacheDir, { log, installImpl }) {
  const install = installImpl || installBrowser;
  let lastLog = 0;
  const result = await install({
    browser: RECORDER_BROWSER_KIND,
    buildId: PINNED_CHROME_BUILD,
    cacheDir,
    baseUrl: process.env.GALCODE_CHROME_DOWNLOAD_BASE_URL || undefined,
    downloadProgressCallback: (downloaded, total) => {
      const now = Date.now();
      if (now - lastLog < 500 && downloaded < total) return;
      lastLog = now;
      const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);
      log?.(`Downloading chrome-headless-shell ${PINNED_CHROME_BUILD}: ${total > 0 ? Math.round((downloaded / total) * 100) + "%" : "?"} (${mb(downloaded)}/${total > 0 ? mb(total) : "?"} MB)`);
    }
  });
  return result;
}

async function snapshotInstall(cacheDir, executablePath, probe) {
  // Snapshot the whole install directory (binary + resources), not just the
  // executable, so partial deletes/corrupt updates are caught by integrity.
  const installDir = path.dirname(executablePath);
  const files = await walkFiles(installDir, cacheDir);
  return {
    browser: RECORDER_BROWSER_KIND,
    buildId: PINNED_CHROME_BUILD,
    platform: detectBrowserPlatform(),
    executablePath: path.relative(cacheDir, executablePath),
    files,
    installedAt: new Date().toISOString(),
    probeVersion: PROBE_VERSION,
    probeOk: Boolean(probe?.ok),
    probedAt: probe ? new Date().toISOString() : null,
    probeError: probe && !probe.ok ? probe.error : null,
    needsNoSandbox: Boolean(probe?.ok && probe.noSandbox)
  };
}

// Resolve a working browser, downloading on first use (never at npm install
// time) and repairing on integrity/probe failure. installImpl/probeImpl are
// injectable so tests stay hermetic.
export async function ensureRecorderBrowser(options = {}) {
  const { cacheDir = recorderCacheDir(), log = () => {}, probeImpl, launchImpl, mesaAvailable } = options;
  // An explicit Turnip request must fail loudly when the host cannot honour it.
  // Silently recording on SwiftShader would "work" — and take 10x longer than
  // the user asked for, which is exactly the bug this backend exists to avoid.
  if (turnipRequested() && !turnipBackendAvailable()) {
    throw new Error(
      "GALCODE_GPU=turnip 但本机没有可用的硬件 GPU 后端：" +
      "需要 KGSL 版 Mesa Vulkan 驱动（GALCODE_TURNIP_ICD 指向 freedreno_kgsl.json）" +
      "且 /dev/kgsl-3d0 可打开。改用 GALCODE_GPU=mesa 或去掉该变量走软件渲染。"
    );
  }
  const hasMesa = mesaAvailable ?? mesaBackendAvailable();
  const manifest = await readManifest(cacheDir);

  // A host that needed Mesa last time must not re-learn it by failing a probe
  // (or a whole recording) on every run. An explicit GALCODE_GPU always wins:
  // the user is deliberately forcing a backend (e.g. to re-test SwiftShader),
  // and silently overriding that would make the flag useless for debugging.
  if (manifest?.gpuBackend === "mesa" && !process.env.GALCODE_GPU && gpuPreference() !== "mesa") setGpuPreference("mesa");

  let firstError;
  try {
    const first = await ensureRecorderBrowserOnCurrentBackend(options);
    if (first) return first;
  } catch (error) {
    firstError = error;
  }

  // The bundled SwiftShader rasterizer is dead on this host. If a system Mesa
  // stack exists, rerun setup against it instead of failing the whole record.
  // ONLY GPU-backend failures qualify: retrying a download/network error on
  // Mesa would just run the same failing install a second time.
  if (firstError?.gpuBackendFailure && gpuPreference() !== "mesa" && hasMesa) {
    log?.("SwiftShader cannot rasterize WebGL here; retrying with the system Mesa (llvmpipe) backend…");
    setGpuPreference("mesa");
    try {
      const retried = await ensureRecorderBrowserOnCurrentBackend(options);
      if (retried) {
        await markRecorderQuirks(cacheDir, { gpuBackend: "mesa" });
        return { ...retried, gpuBackend: "mesa" };
      }
    } catch (error) {
      firstError = error;
    }
    setGpuPreference(null);
  }
  throw firstError;
}

async function ensureRecorderBrowserOnCurrentBackend({ cacheDir = recorderCacheDir(), log = () => {}, installImpl, probeImpl, launchImpl } = {}) {
  const probe = probeImpl || ((exe) => probeBrowserCapabilities(exe, { launchImpl }));
  const manifest = await readManifest(cacheDir);

  if (manifest) {
    const integrity = await checkInstallIntegrity(cacheDir, manifest);
    if (integrity.ok && manifest.probeOk && manifest.probeVersion === PROBE_VERSION) {
      return { executablePath: integrity.executablePath, buildId: manifest.buildId, repaired: false, needsNoSandbox: Boolean(manifest.needsNoSandbox), deterministicDriver: manifest.deterministicDriver || null };
    }
    if (integrity.ok && (!manifest.probeOk || manifest.probeVersion !== PROBE_VERSION)) {
      // Installed but never probed (or probe failed last time): probe in place
      // before deciding a re-download is needed.
      const probeResult = await probe(integrity.executablePath);
      if (probeResult.ok) {
        await writeManifest(cacheDir, { ...manifest, probeVersion: PROBE_VERSION, probeOk: true, probedAt: new Date().toISOString(), probeError: null, needsNoSandbox: Boolean(probeResult.noSandbox) });
        return { executablePath: integrity.executablePath, buildId: manifest.buildId, repaired: false, needsNoSandbox: Boolean(probeResult.noSandbox), deterministicDriver: manifest.deterministicDriver || null };
      }
      // A GPU-backend failure is not a broken download: re-downloading the
      // same binary cannot fix SwiftShader, so surface it to the caller, which
      // retries on Mesa instead.
      if (probeResult.gpuBackendFailure) {
        const error = new Error(`chrome-headless-shell failed capability probe: ${probeResult.error}`);
        error.gpuBackendFailure = true;
        throw error;
      }
      log?.(`Recorder browser failed its capability probe (${probeResult.error}); repairing…`);
    } else {
      log?.(`Recorder browser install is incomplete (${integrity.reason}${integrity.missing?.length ? `: ${integrity.missing.slice(0, 3).join(", ")}` : ""}); repairing…`);
    }
  }

  // Install (first use) or repair (broken install): wipe, download, probe;
  // if a fresh download still fails the probe, retry the whole thing once.
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.mkdir(cacheDir, { recursive: true });
    log?.(`${attempt > 0 ? "Retrying download" : "Downloading"} chrome-headless-shell ${PINNED_CHROME_BUILD} → ${cacheDir}`);
    let executablePath;
    try {
      const installed = await downloadBrowser(cacheDir, { log, installImpl });
      executablePath = installed.executablePath || computeExecutablePath({
        browser: RECORDER_BROWSER_KIND,
        buildId: PINNED_CHROME_BUILD,
        cacheDir
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    log?.("Probing browser capabilities (CDP HeadlessExperimental.beginFrame)…");
    const probeResult = await probe(executablePath);
    await writeManifest(cacheDir, await snapshotInstall(cacheDir, executablePath, probeResult));
    if (probeResult.ok) {
      log?.(`Recorder browser ready: ${executablePath}${probeResult.noSandbox ? " (no-sandbox mode)" : ""}`);
      return { executablePath, buildId: PINNED_CHROME_BUILD, repaired: attempt > 0 || Boolean(manifest), needsNoSandbox: Boolean(probeResult.noSandbox), deterministicDriver: manifest?.deterministicDriver || null };
    }
    // Same rule as the in-place probe above: a dead GPU backend is not a
    // corrupt download. Surface it immediately (tagged) so the outer Mesa
    // fallback can take over, instead of re-downloading the same 274 MB.
    if (probeResult.gpuBackendFailure) {
      const error = new Error(`chrome-headless-shell failed capability probe: ${probeResult.error}`);
      error.gpuBackendFailure = true;
      throw error;
    }
    lastError = new Error(`chrome-headless-shell failed capability probe: ${probeResult.error}`);
  }
  throw new Error([
    `Could not set up the recorder browser: ${lastError?.message || "unknown error"}.`,
    `Galcode downloads a pinned chrome-headless-shell (${PINNED_CHROME_BUILD}) into .galcode/browser on first use.`,
    "Check network access to https://storage.googleapis.com (or set GALCODE_CHROME_DOWNLOAD_BASE_URL to a mirror)",
    "and retry `galcode record`."
  ].join(" "));
}

// Persist mid-record discoveries (sandbox kills, beginFrame traps) so the next
// run starts with the right quirks instead of re-learning them by crashing.
export async function markRecorderQuirks(cacheDir = recorderCacheDir(), quirks = {}) {
  const manifest = await readManifest(cacheDir);
  if (!manifest) return;
  const next = { ...manifest };
  if (quirks.needsNoSandbox) next.needsNoSandbox = true;
  if (quirks.deterministicDriver) next.deterministicDriver = quirks.deterministicDriver;
  if (quirks.gpuBackend) next.gpuBackend = quirks.gpuBackend;
  await writeManifest(cacheDir, next);
}

export async function markNeedsNoSandbox(cacheDir = recorderCacheDir()) {
  await markRecorderQuirks(cacheDir, { needsNoSandbox: true });
}

// Fast, launch-free status for `galcode doctor`.
export async function recorderBrowserStatus(cacheDir = recorderCacheDir()) {
  const manifest = await readManifest(cacheDir);
  if (!manifest) {
    return { installed: false, ok: false, detail: "not installed — downloaded on first `galcode record`" };
  }
  const integrity = await checkInstallIntegrity(cacheDir, manifest);
  if (!integrity.ok) {
    return {
      installed: true,
      ok: false,
      buildId: manifest.buildId,
      detail: `${manifest.buildId} — corrupt (${integrity.reason}${integrity.missing?.length ? ": " + integrity.missing.slice(0, 2).join(", ") : ""}); next 'galcode record' will repair`
    };
  }
  return {
    installed: true,
    ok: Boolean(manifest.probeOk),
    buildId: manifest.buildId,
    detail: `${manifest.buildId} — integrity OK, ${manifest.probeOk ? "capability probe OK" : "not yet probed (will probe on next record)"}${manifest.probeError ? `, last probe error: ${manifest.probeError}` : ""}`
  };
}
