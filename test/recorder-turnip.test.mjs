import { describe, it, expect } from "vitest";
import {
  TURNIP_ICD_ENV,
  turnipBackendArgs,
  turnipBackendEnv,
  resolveTurnipIcd,
  turnipBackendAvailable,
  isHardwareRenderer,
  describeTurnipBackend
} from "../src/recorder/turnip.mjs";

// Turnip/KGSL backend tests. These are hermetic: every check that would touch
// the host (ICD file, /dev/kgsl-3d0) is driven through the explicit env vars the
// module already supports, so the suite passes on CI machines with no GPU.

describe("turnipBackendArgs", () => {
  it("pins the flags that were verified to be necessary", () => {
    const args = turnipBackendArgs({});
    expect(args).toContain("--use-angle=vulkan");
    expect(args).toContain("--in-process-gpu");
  });

  it("keeps --in-process-gpu, which is the one flag that cannot be dropped", () => {
    // Without it the GPU subprocess dies with exit_code=7 under proot and ANGLE
    // silently degrades to SwiftShader; the recording still works, just slowly.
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
    expect(resolveTurnipIcd({ GALCODE_TURNIP_ICD: "/nonexistent/icd.json" })).toBeNull();
  });

  it("honours GALCODE_TURNIP_ICD over the built-in candidates", () => {
    // /etc/hostname always exists; the point is that the explicit value wins
    // and is returned verbatim rather than being replaced by a candidate.
    const icd = resolveTurnipIcd({ GALCODE_TURNIP_ICD: "/etc/hostname" });
    expect(icd).toBe("/etc/hostname");
  });
});

describe("turnipBackendEnv", () => {
  it("returns null when no ICD resolves", () => {
    expect(turnipBackendEnv({ GALCODE_TURNIP_ICD: "/nonexistent/icd.json" })).toBeNull();
  });

  it("sets VK_DRIVER_FILES and leaves the rest of the environment intact", () => {
    const env = turnipBackendEnv({ GALCODE_TURNIP_ICD: "/etc/hostname", PATH: "/usr/bin" });
    expect(env[TURNIP_ICD_ENV]).toBe("/etc/hostname");
    expect(env.PATH).toBe("/usr/bin");
  });

  it("never rewrites the system ICD directory variable", () => {
    // Pointing VK_ICD_FILENAMES at our build would break every other Vulkan
    // program on the host; only VK_DRIVER_FILES is scoped to this launch.
    const env = turnipBackendEnv({ GALCODE_TURNIP_ICD: "/etc/hostname" });
    expect(env.VK_ICD_FILENAMES).toBeUndefined();
  });
});

describe("turnipBackendAvailable", () => {
  it("is false when the ICD is missing", () => {
    expect(turnipBackendAvailable({ env: { GALCODE_TURNIP_ICD: "/nonexistent/icd.json" } })).toBe(false);
  });

  it("can skip the KGSL probe for a caller that brought its own device", () => {
    // requireKgsl:false is for hosts wired up through some other path; the ICD
    // alone then decides availability.
    const available = turnipBackendAvailable({
      env: { GALCODE_TURNIP_ICD: "/etc/hostname" },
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
    // An empty renderer means the GPU process never came up; calling that
    // "hardware" would skip the very check this function exists to perform.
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
    const text = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: "/nonexistent/icd.json" } });
    expect(text).toContain("未找到");
    expect(text).toContain("GALCODE_TURNIP_ICD");
  });

  it("distinguishes a missing device node from a missing driver", () => {
    // The two failure modes need different fixes, so the message must differ.
    const missingDriver = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: "/nonexistent/icd.json" } });
    const withDriver = describeTurnipBackend({ env: { GALCODE_TURNIP_ICD: "/etc/hostname" } });
    expect(withDriver).not.toBe(missingDriver);
  });
});
