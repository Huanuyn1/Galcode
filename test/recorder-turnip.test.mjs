import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TURNIP_ICD_ENV,
  turnipBackendArgs,
  turnipBackendEnv,
  resolveTurnipIcd,
  turnipBackendAvailable,
  isHardwareRenderer,
  describeTurnipBackend
} from "../src/recorder/turnip.mjs";

// 测试自行创建 ICD 路径，不依赖宿主机的文件。
let fixtureDir, icdPath, missingIcdPath;
beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "galcode-turnip-test-"));
  icdPath = path.join(fixtureDir, "freedreno_kgsl.json");
  missingIcdPath = path.join(fixtureDir, "missing.json");
  fs.writeFileSync(icdPath, "{}");
});
afterAll(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});

describe("turnipBackendArgs", () => {
  it("pins the flags that were verified to be necessary", () => {
    const args = turnipBackendArgs({});
    expect(args).toContain("--use-angle=vulkan");
    expect(args).toContain("--in-process-gpu");
  });

  it("keeps --in-process-gpu, which is the one flag that cannot be dropped", () => {
    // 真机上不加此参数时，PRoot 内的 GPU 子进程曾以 exit_code=7 退出，ANGLE 会退回较慢的 SwiftShader。
    expect(turnipBackendArgs({})).toContain("--in-process-gpu");
  });

  it("appends GALCODE_TURNIP_EXTRA_ARGS", () => {
    const args = turnipBackendArgs({ GALCODE_TURNIP_EXTRA_ARGS: "--foo=1  --bar=2" });
    expect(args).toContain("--foo=1");
    expect(args).toContain("--bar=2");
  });
});

describe("resolveTurnipIcd", () => {
  it("returns null for an explicit path that does not exist", () => {
    expect(resolveTurnipIcd({ GALCODE_TURNIP_ICD: missingIcdPath })).toBeNull();
  });

  it("honours GALCODE_TURNIP_ICD over the built-in candidates", () => {
    const icd = resolveTurnipIcd({ GALCODE_TURNIP_ICD: icdPath });
    expect(icd).toBe(icdPath);
  });
});

describe("turnipBackendEnv", () => {
  it("returns null when no ICD resolves", () => {
    expect(turnipBackendEnv({ GALCODE_TURNIP_ICD: missingIcdPath })).toBeNull();
  });

  it("sets VK_DRIVER_FILES and leaves the rest of the environment intact", () => {
    const env = turnipBackendEnv({ GALCODE_TURNIP_ICD: icdPath, PATH: "/usr/bin" });
    expect(env[TURNIP_ICD_ENV]).toBe(icdPath);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("never rewrites the system ICD directory variable", () => {
    // 本次启动只设置 VK_DRIVER_FILES；不改已有的 VK_ICD_FILENAMES。
    const env = turnipBackendEnv({ GALCODE_TURNIP_ICD: icdPath });
    expect(env.VK_ICD_FILENAMES).toBeUndefined();
  });
});

describe("turnipBackendAvailable", () => {
  it("is false when the ICD is missing", () => {
    expect(turnipBackendAvailable({ env: { GALCODE_TURNIP_ICD: missingIcdPath } })).toBe(false);
  });

  it("can skip the KGSL probe for a caller that brought its own device", () => {
    // requireKgsl:false 用于已经通过其他方式接入设备的主机，不要求检查 KGSL 节点。
    const available = turnipBackendAvailable({
      env: { GALCODE_TURNIP_ICD: icdPath },
      requireKgsl: false
    });
    expect(available).toBe(process.platform === "linux" && process.arch === "arm64");
  });
});

describe("isHardwareRenderer", () => {
  it("accepts a real Turnip renderer string", () => {
    const renderer = "ANGLE (Qualcomm, Vulkan 1.4.368 (Turnip Adreno (TM) 750 (0x43051401)), turnip Mesa driver)";
    expect(isHardwareRenderer(renderer)).toBe(true);
  });

  it("rejects SwiftShader", () => {
    expect(isHardwareRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)), SwiftShader driver)")).toBe(false);
  });

  it("rejects llvmpipe", () => {
    expect(isHardwareRenderer("ANGLE (Mesa, llvmpipe (LLVM 20.1.2, 128 bits), OpenGL 4.5)")).toBe(false);
  });

  it("rejects an empty string rather than treating it as hardware", () => {
    // 渲染器名称为空时不能视为硬件渲染，否则就绕过了校验。
    expect(isHardwareRenderer("")).toBe(false);
    expect(isHardwareRenderer(undefined)).toBe(false);
  });

  it("accepts Mali and PowerVR strings", () => {
    expect(isHardwareRenderer("ANGLE (ARM, Mali-G715, OpenGL ES 3.2)")).toBe(true);
    expect(isHardwareRenderer("ANGLE (Imagination Technologies, PowerVR Rogue GE8320, OpenGL ES 3.2)")).toBe(true);
  });
});

describe("describeTurnipBackend", () => {
  it("explains a missing ICD instead of failing silently", () => {
    const text = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: missingIcdPath } });
    expect(text).toContain("未找到");
    expect(text).toContain("GALCODE_TURNIP_ICD");
  });

  it("does not report a missing driver when the ICD exists", () => {
    const missingDriver = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: missingIcdPath } });
    const withDriver = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: icdPath } });
    expect(withDriver).not.toBe(missingDriver);
  });
});
