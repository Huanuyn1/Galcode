import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveDshHome,
  resolveProfileDir,
  profileReadiness,
  hostProfileReadiness,
  setupDshProfile,
  setupAppProfile,
  DSH_PROFILE_NAME,
  DSH_APP_PROFILE_NAME,
  DSH_TUI_PACKAGE,
  DSH_BUNDLE_PACKAGE
} from "../src/dsh-profile.mjs";

// dsh-profile unit tests. Hermetic: no network and no real pnpm/dsh runs —
// setup's install/verify seams are stubbed, everything else runs against a
// scratch DSH_HOME in the temp dir.

const HOME = os.homedir();
const scratchDirs = [];

afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

function scratchDir(name) {
  const dir = path.join(os.tmpdir(), `galcode-test-${name}-${process.pid}-${scratchDirs.length}`);
  scratchDirs.push(dir);
  return dir;
}

describe("resolveDshHome", () => {
  it("prefers an explicit configured path over the environment", () => {
    expect(resolveDshHome("/configured/dsh", { DSH_HOME: "/env/dsh" })).toBe(path.resolve("/configured/dsh"));
  });

  it("uses $DSH_HOME when set", () => {
    expect(resolveDshHome(undefined, { DSH_HOME: "/env/dsh" })).toBe(path.resolve("/env/dsh"));
  });

  it("treats a blank $DSH_HOME as unset and falls back to ~/.dsh", () => {
    for (const blank of ["", "   ", "\t"]) {
      expect(resolveDshHome(undefined, { DSH_HOME: blank })).toBe(path.resolve(HOME, ".dsh"));
    }
  });

  it("defaults to ~/.dsh without the env var", () => {
    expect(resolveDshHome(undefined, {})).toBe(path.resolve(HOME, ".dsh"));
  });

  it("expands ~, ~/ and ~\\ prefixes against the OS home", () => {
    expect(resolveDshHome("~", {})).toBe(path.resolve(HOME));
    expect(resolveDshHome("~/data", {})).toBe(path.resolve(HOME, "data"));
    expect(resolveDshHome("~\\data", {})).toBe(path.resolve(HOME, "data"));
    expect(resolveDshHome(undefined, { DSH_HOME: "~/dsh" })).toBe(path.resolve(HOME, "dsh"));
  });
});

describe("profileReadiness", () => {
  it("reports a missing manifest first", () => {
    const dir = scratchDir("readiness");
    expect(profileReadiness(null, dir)).toEqual(["package.json missing"]);
  });

  it("lists missing bundles and missing installed packages", () => {
    const dir = scratchDir("readiness");
    mkdirSync(dir, { recursive: true });
    const manifest = { dependencies: {}, dsh: { profile: { bundles: [] } } };
    const problems = profileReadiness(manifest, dir);
    expect(problems.some((problem) => problem.includes("@deepseek-ai/dsh-base"))).toBe(true);
    expect(problems.some((problem) => problem.includes(DSH_BUNDLE_PACKAGE))).toBe(true);
  });

  it("does not require the optional dsh-tui bundle", () => {
    const dir = scratchDir("readiness");
    mkdirSync(path.join(dir, "node_modules", "dsh-galcode"), { recursive: true });
    const manifest = { dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", DSH_BUNDLE_PACKAGE] } } };
    expect(profileReadiness(manifest, dir)).not.toContain(`${DSH_TUI_PACKAGE} not installed`);
    expect(profileReadiness(manifest, dir)).toEqual([]);
  });

  it("passes when the manifest and node_modules markers are complete", () => {
    const dir = scratchDir("readiness");
    mkdirSync(path.join(dir, "node_modules", "@deepseek-harness-tui", "dsh-tui"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "dsh-galcode"), { recursive: true });
    const manifest = { dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", DSH_TUI_PACKAGE, DSH_BUNDLE_PACKAGE] } } };
    expect(profileReadiness(manifest, dir)).toEqual([]);
  });
});

describe("hostProfileReadiness", () => {
  it("accepts a host profile that has its own base bundle but no dsh-tui", () => {
    const dir = scratchDir("host-readiness");
    mkdirSync(path.join(dir, "node_modules", "dsh-galcode"), { recursive: true });
    const manifest = { dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", DSH_BUNDLE_PACKAGE] } } };
    expect(hostProfileReadiness(manifest, dir)).toEqual([]);
  });

  it("does not require the host to carry the base bundle at all", () => {
    const dir = scratchDir("host-readiness");
    mkdirSync(dir, { recursive: true });
    expect(hostProfileReadiness({ dependencies: {}, dsh: { profile: { bundles: [] } } }, dir))
      .toEqual([`bundle list missing ${DSH_BUNDLE_PACKAGE}`, `${DSH_BUNDLE_PACKAGE} not installed`]);
  });
});

describe("setupDshProfile (stubbed official install/verify)", () => {
  const fakeDsh = { jsPath: "/fake/dsh.js", version: "0.2.0-rc.2" };

  function stubOfficialInstall(profileDir) {
    const manifestPath = path.join(profileDir, "package.json");
    const existing = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, "utf8"))
      : { name: "dsh-profile-galcode", private: true };
    const bundles = ["@deepseek-ai/dsh-base"];
    for (const bundle of [DSH_TUI_PACKAGE, DSH_BUNDLE_PACKAGE, ...(existing.dsh?.profile?.bundles || [])]) {
      if (!bundles.includes(bundle)) bundles.push(bundle);
    }
    const manifest = {
      ...existing,
      dependencies: {
        ...(existing.dependencies || {}),
        [DSH_TUI_PACKAGE]: "0.13.0",
        [DSH_BUNDLE_PACKAGE]: "link:/fake/dsh-galcode"
      },
      dsh: { ...(existing.dsh || {}), profile: { bundles } }
    };
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    mkdirSync(path.join(profileDir, "node_modules", "@deepseek-harness-tui", "dsh-tui"), { recursive: true });
    mkdirSync(path.join(profileDir, "node_modules", "dsh-galcode"), { recursive: true });
    if (!existsSync(path.join(profileDir, "cordis.patch.yml"))) writeFileSync(path.join(profileDir, "cordis.patch.yml"), "[]\n", "utf8");
    return Promise.resolve();
  }

  function options(home, log = () => {}) {
    return {
      dshHome: home,
      log,
      dsh: fakeDsh,
      install: stubOfficialInstall,
      verify: async () => {}
    };
  }

  it("delegates profile creation to dsh and preserves user changes on re-run", async () => {
    const home = scratchDir("dsh-home");
    const profileDir = resolveProfileDir(home);
    const lines = [];
    await setupDshProfile(options(home, (line) => lines.push(line)));
    expect(lines.some((line) => line.includes("dsh plugin"))).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(profileDir, "package.json"), "utf8"));
    expect(manifest.dsh.profile.bundles).toEqual(["@deepseek-ai/dsh-base", DSH_TUI_PACKAGE, DSH_BUNDLE_PACKAGE]);
    expect(manifest.dependencies[DSH_BUNDLE_PACKAGE]).toBe("link:/fake/dsh-galcode");

    writeFileSync(path.join(profileDir, "cordis.patch.yml"), "# user notes\n[]\n", "utf8");
    manifest.dependencies["some-user-plugin"] = "1.2.3";
    manifest.dsh.profile.bundles.push("some-user-plugin");
    writeFileSync(path.join(profileDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    await setupDshProfile(options(home));
    expect(readFileSync(path.join(profileDir, "cordis.patch.yml"), "utf8")).toBe("# user notes\n[]\n");
    const merged = JSON.parse(readFileSync(path.join(profileDir, "package.json"), "utf8"));
    expect(merged.dependencies["some-user-plugin"]).toBe("1.2.3");
    expect(merged.dsh.profile.bundles).toEqual(["@deepseek-ai/dsh-base", DSH_TUI_PACKAGE, DSH_BUNDLE_PACKAGE, "some-user-plugin"]);
    expect(merged.dsh.profile.bundles.filter((bundle) => bundle === DSH_TUI_PACKAGE)).toHaveLength(1);
  });

  it("resolves dsh through the injectable installer seam", async () => {
    const home = scratchDir("dsh-home-ensure");
    let ensured = 0;
    await setupDshProfile({
      ...options(home),
      dsh: undefined,
      ensureDsh: async () => { ensured += 1; return fakeDsh; }
    });
    expect(ensured).toBe(1);
  });

  it("fails when the official install leaves the profile incomplete", async () => {
    const home = scratchDir("dsh-home-broken");
    await expect(setupDshProfile({
      ...options(home),
      install: async () => {}
    })).rejects.toThrow("profile install incomplete");
  });
});

describe("setupAppProfile (composing into an app-owned profile)", () => {
  const fakeDsh = { jsPath: "/fake/dsh.js", version: "0.2.0-rc.2" };

  // Simulates the host app's profile: it already carries its own base and UI
  // bundles plus host-specific dependencies, and must keep them untouched.
  function seedHostProfile(home, profileName = DSH_APP_PROFILE_NAME) {
    const profileDir = resolveProfileDir(home, profileName);
    mkdirSync(profileDir, { recursive: true });
    const manifest = {
      name: `dsh-profile-${profileName}`,
      private: true,
      dependencies: { "@some-host/plugin": "1.0.0" },
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@some-host/plugin"] } }
    };
    writeFileSync(path.join(profileDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    writeFileSync(path.join(profileDir, "cordis.patch.yml"), "# host patch\n[]\n", "utf8");
    return profileDir;
  }

  function hostInstall(profileDir) {
    const manifestPath = path.join(profileDir, "package.json");
    const existing = JSON.parse(readFileSync(manifestPath, "utf8"));
    const bundles = [...(existing.dsh?.profile?.bundles || [])];
    if (!bundles.includes(DSH_BUNDLE_PACKAGE)) bundles.push(DSH_BUNDLE_PACKAGE);
    const manifest = {
      ...existing,
      dependencies: { ...(existing.dependencies || {}), [DSH_BUNDLE_PACKAGE]: "link:/fake/dsh-galcode" },
      dsh: { ...(existing.dsh || {}), profile: { bundles } }
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    mkdirSync(path.join(profileDir, "node_modules", "dsh-galcode"), { recursive: true });
    return Promise.resolve();
  }

  it("adds the bundle to the host profile and leaves host config alone", async () => {
    const home = scratchDir("app-home");
    const profileDir = seedHostProfile(home);
    const lines = [];
    await setupAppProfile({
      dshHome: home,
      dsh: fakeDsh,
      log: (line) => lines.push(line),
      install: hostInstall,
      verify: async () => {}
    });

    const manifest = JSON.parse(readFileSync(path.join(profileDir, "package.json"), "utf8"));
    expect(manifest.dsh.profile.bundles).toEqual([
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "@some-host/plugin",
      DSH_BUNDLE_PACKAGE
    ]);
    expect(manifest.dependencies["@some-host/plugin"]).toBe("1.0.0");
    expect(readFileSync(path.join(profileDir, "cordis.patch.yml"), "utf8")).toBe("# host patch\n[]\n");
    expect(lines.some((line) => line.includes(DSH_APP_PROFILE_NAME))).toBe(true);
  });

  it("defaults to the web profile and honours an explicit profile name", async () => {
    const home = scratchDir("app-home-name");
    seedHostProfile(home);
    seedHostProfile(home, "desktop");
    const seen = [];
    const record = (profileDir, dsh) => { seen.push(profileDir); return hostInstall(profileDir); };
    await setupAppProfile({ dshHome: home, dsh: fakeDsh, install: record, verify: async () => {} });
    await setupAppProfile({ dshHome: home, dsh: fakeDsh, profile: "desktop", install: record, verify: async () => {} });
    expect(seen[0]).toBe(resolveProfileDir(home, DSH_APP_PROFILE_NAME));
    expect(seen[1]).toBe(resolveProfileDir(home, "desktop"));
  });

  it("refuses to invent a profile the host app never created", async () => {
    const home = scratchDir("app-home-missing");
    await expect(setupAppProfile({
      dshHome: home,
      dsh: fakeDsh,
      install: hostInstall,
      verify: async () => {}
    })).rejects.toThrow("does not exist");
  });

  it("fails when the host install does not land the bundle", async () => {
    const home = scratchDir("app-home-broken");
    seedHostProfile(home);
    await expect(setupAppProfile({
      dshHome: home,
      dsh: fakeDsh,
      install: async () => {},
      verify: async () => {}
    })).rejects.toThrow("host profile install incomplete");
  });
});
