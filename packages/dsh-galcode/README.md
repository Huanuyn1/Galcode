# dsh-galcode

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) bundle for
[Galcode](https://github.com/Huanuyn1/Galcode) — the MyGO/Ave Mujica WebGAL
fan-work generator.

Installed into a dsh profile, this bundle contributes:

- **`mcp-galcode`** — an `@deepseek-ai/dsh-mcp-client` row bridging the
  `galcode-mcp` stdio MCP server. Its tools register globally as
  `mcp__galcode__galcode_validate_story`, `mcp__galcode__galcode_compile_story`,
  `mcp__galcode__galcode_preview_start`, `mcp__galcode__galcode_preview_stop`,
  `mcp__galcode__galcode_render_video`, `mcp__galcode__galcode_job_status`,
  `mcp__galcode__galcode_cancel_job`,
  `mcp__galcode__galcode_list_outputs`, `mcp__galcode__galcode_read_output`,
  `mcp__galcode__galcode_read_log`.
- **`preset-galcode`** — an `@deepseek-ai/dsh-agent-preset` declaration: the
  Galcode creative-director persona (ported from the CLI's built-in prompts),
  the bundled skills, filesystem/shell/ask-user/todo tools, and compaction.
- **skills/** — `story-schema`, `webgal-rules`, `asset-conventions`,
  `live2d-licensing`, `live2d-directing`, mounted through
  `@deepseek-ai/dsh-skill-filesystem`.
- **No model override.** The bundle deliberately does not touch
  `agent-default-model`; a host that owns its own profile (DSH-Go, the official
  web app) keeps the provider/model the user picked.
- **Preset registry stays the host's.** Only `dsh-tui-agent-preset-registry`
  (the community TUI's own row) is pointed at `galcode`, and only when
  `@deepseek-harness-tui/dsh-tui` is actually installed. A host that uses the
  official `agent-preset-registry` keeps its own default; opt in explicitly if
  you want `galcode` to be the default persona.

### Host-profile neutrality

`cordis.patch.yml` used to assume it owned the whole profile. That breaks when
the bundle is mounted into a host-managed profile, so the patch files now avoid
anything that would rewrite a host decision:

- `disabled` is **not** used as a conditional switch. `dsh-app-boot` applies
  patch rows with `target[key] = value`, so a `disabled: true` row on a `group`
  turns the group's own plugin off rather than the row. Conditional rows instead
  ride on `dsh-tui-agent-preset-registry`, which simply does not exist unless
  the TUI bundle is present.

## MCP server command resolution

1. `$GALCODE_MCP_SERVER` — absolute path of `bin/galcode-mcp.js`, set by the
   `galcode` launcher before spawning dsh; the row then runs it with the
   current Node executable (Windows-safe: no `.cmd` shim spawning).
2. `galcode-mcp` — the bin the published `galcode` npm package puts on PATH
   (POSIX fallback for dsh sessions launched without the `galcode` wrapper).

For local development:

```bash
GALCODE_MCP_SERVER=/path/to/Galcode/bin/galcode-mcp.js dsh --profile galcode
```

## Layout

```
cordis.patch.yml          host-plane rows (mcp bridge, model/preset defaults)
presets/galcode.patch.yml the galcode agent preset declaration
skills/<name>/SKILL.md    bundled skills
```

This package contains no runtime code; everything is declarative YAML plus
skill markdown. It is shipped inside the `galcode` npm package
(`packages/dsh-galcode`) and installed into the dsh profile from that local
path — it is not published to npm on its own.

Installation and bundle membership are owned by the official command:

```bash
dsh plugin --profile galcode add /path/to/Galcode/packages/dsh-galcode
```

The manifest declares the supported runtime through `engines.dsh`; the ordered
`dsh.bundle.patch` files contribute the host and preset layers.
