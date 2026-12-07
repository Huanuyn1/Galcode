# Galcode

[![npm version](https://img.shields.io/npm/v/galcode.svg)](https://www.npmjs.com/package/galcode)
[![CI](https://github.com/Huanuyn1/Galcode/actions/workflows/ci.yml/badge.svg)](https://github.com/Huanuyn1/Galcode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

AI 驱动的 WebGAL 二创工作室。输入一句脑洞，Galcode 会和你讨论剧情、生成 story JSON、校验并编译成 WebGAL 工程，然后起一个本地预览服务器——在浏览器里直接看你的 MyGO / Ave Mujica 小剧场；确认满意后一键录制成 mp4 成片。

现在的 Galcode 是一个以 [dsh](https://github.com/deepseek-ai/deepseek-harness)（DeepSeek Harness）为主体的终端应用：裸 `galcode` 启动一个 TUI 创作台，里面是带着 Galcode 人格、技能和全套工具的 AI 导演。视频录制基于 Chromium（chrome-headless-shell + CDP）确定性逐帧渲染：动作与台词节奏和墙钟渲染耗时完全解耦，出片始终丝滑。更新记录见 [CHANGELOG.md](CHANGELOG.md)；GUI 时代（v0.1 Electron）存档见文末。

第一次使用建议先看新手手册：**如果你没有 CS 基础，请看 [小白看这里](docs/小白看这里.md)**——从装 Node 到录出成片，每一步都按零基础写。

## 平台支持

- **Linux / macOS**：完整链路（创作→预览→录制）已实测通过。
- **Windows**：CI 上会跑单元测试和 CLI 冒烟，但**完整的创作→录制链路尚未在 Windows 上人工验收**，不保证开箱即用。Windows 用户遇到问题请到 [Issues](https://github.com/Huanuyn1/Galcode/issues) 反馈。

## 快速开始

### 1. 安装 Node.js

需要 Node.js **^22.19 或 >=24**。

```powershell
# Windows PowerShell
winget install OpenJS.NodeJS.LTS
```

```bash
# macOS
brew install node
```

```bash
# Ubuntu / Debian（仓库源版本过旧时建议改用 NodeSource 或 nvm）
sudo apt update
sudo apt install -y nodejs npm
```

检查：

```bash
node --version
```

只依赖云端大模型 API，不需要本地模型，不需要 GPU。ffmpeg 仅在录制视频时是必需项（`galcode record`），不录制的话可以不用装。

### 2. 安装 Galcode

```bash
npm i -g galcode
```

### 3. 启动

```bash
galcode
```

第一次运行会自动完成初始化：通过官方 `dsh plugin --profile galcode add` 在 `$DSH_HOME/profiles/galcode`（默认 `~/.dsh/profiles/galcode`）创建并维护 dsh profile，将社区 TUI（`@deepseek-harness-tui/dsh-tui`）和 Galcode 的 dsh bundle（`dsh-galcode`，随包附带在 `packages/dsh-galcode`）注册进 `dsh.profile.bundles`，自检通过后进入 TUI。pnpm 由 Galcode 附带并提供给官方插件命令；重复 setup 不会清除你的依赖、bundle 顺序或 `cordis.patch.yml`。dsh 运行时（`@deepseek-ai/dsh` 0.2.0-rc.2）随 Galcode 一起安装，不需要单独准备。

### 4. 配置模型

模型配置完全由 dsh 管理。首次进入 TUI 时按引导（onboarding）填入 DeepSeek 官方 API key 即可，之后也可以在 TUI 内用 `/login` 或 `/settings` 修改；或者提前设置环境变量 `DEEPSEEK_API_KEY`。

### 5. WebGAL 引擎

WebGAL 引擎目录（`vendor/webgal-mygo`）不随仓库和 npm 包分发（已 gitignore），由安装器按需下载。源码安装时运行：

```bash
node scripts/galcode-bootstrap.mjs install   # 或 npm run install:all
```

npm 全局安装后如果 `galcode doctor` 提示缺少 WebGAL 引擎，运行：

```bash
node "$(npm root -g)/galcode/scripts/galcode-bootstrap.mjs install"
```

不装引擎也能讨论和生成 story JSON，只是编译后的预览跑不起来。

## 在 TUI 里做一部片子

TUI 里的 agent 使用 `galcode` 预设：人格移植自旧版 writer/discuss/brainstorm 提示词，挂载着五个技能（`story-schema`、`webgal-rules`、`asset-conventions`、`live2d-licensing`、`live2d-directing`）和一组 MCP 工具。典型工作流就是直接跟它聊天：

1. **讨论**：告诉它你想写什么——「灯和爱音，雨夜，排练前误会，结尾不要大和解」。它会帮你打磨主题、角色、时长和情绪基调。
2. **故事设计**：为主要角色建立 want/need/defense/change，为每个场景写清 pov/goal/obstacle/turn/exitState；再写台词 subtext 和语义演出并做一次人物/因果复核。
3. **生成**：方向清晰后，它会读取角色写作约束与素材的 Live2D 能力目录，写出完整的 story JSON；chara 模型用 acting 表达动作/表情意图，由程序解析真实 ID。
4. **校验**：调用 `galcode_validate_story` 检查结构、素材 id、动作/表情，有错自动修。
5. **编译**：调用 `galcode_compile_story` 生成 WebGAL 工程到 `outputs/<作品名>/`。
6. **预览**：调用 `galcode_preview_start`，等它打印出 URL（形如 `http://127.0.0.1:3000`），用浏览器打开就能看片。看完让它调用 `galcode_preview_stop` 收工。

写得不好就换个主题再来一次。欲速则不达。

## Live2D 配布与版权边界

公开仓库和 npm 包**不会**内置 Live2D SDK runtime（`live2d.min.js`、`live2dcubismcore.min.js`），也不会内置官方 Live2D 模型、动作、贴图等版权资源——这些文件由对应权利方版权所有，不能二次分发。

- **runtime**：从合法渠道获得两个 runtime 文件后，运行
  `galcode cli install-live2d-runtime --from <所在目录>`，它们会被复制到 WebGAL 引擎的 `public/lib/`。
- **模型包**：官方模型以 Cubism 2/3/4 zip 压缩包形式放进素材目录（`figure/`）后，`galcode cli prepare-live2d`（或生成时自动）会把可渲染的包解压到 `.galcode/live2d-cache` 并挂载进编译产物。
- **获取方式**：需要完整演示素材的用户，请移步作者 B 站账号观看本项目介绍视频，并按视频里的进群方式获取完整文件。
- **没有这些文件也能用**：缺少 runtime 时 WebGAL 会静默禁用 Live2D——预览里只有背景和文字，故事本身照常编译、照常播放。TUI 里的 agent 通过 `live2d-licensing` 技能了解这套边界，会在素材缺失时主动告诉你缺什么、去哪补。

## 环境自检与初始化

```bash
galcode doctor    # 检查 Node、dsh、profile、WebGAL 引擎、Live2D runtime、ffmpeg、录制浏览器
galcode setup     # 只初始化/修复 dsh profile（幂等，可重复运行）
```

`doctor` 中 Live2D runtime、ffmpeg 和录制浏览器是 WARN 级（缺了不影响核心流程），其余是必需项。

## 装进已有宿主（DSH-Go / 自带 profile 的应用）

`galcode setup` 面向 Galcode 自管的 TUI profile（会安装 `@deepseek-harness-tui/dsh-tui` 并自起一个 dsh 进程）。如果你已经在用别人管好的 dsh profile——典型是 **DSH-Go 手机 App**，它自己维护 `web` profile 并自带宿主——用 `setup-app` 把 Galcode 直接组合进去，不碰 TUI、不装启动器：

```bash
galcode setup-app                     # 默认装进 web profile
galcode setup-app --profile <名字>    # 指定其它已存在的 profile
```

它只做两件事：把 `dsh-galcode` bundle `add link:` 进目标 profile 并写进 `dsh.profile.bundles`，然后跑 `dsh --profile <p> --dump-config` 自检 `mcp-galcode` / `preset-galcode` 是否真的组合进去了。幂等，可重复运行。

装好之后宿主里会多出 10 个 `galcode_*` MCP 工具（`validate_story`、`compile_story`、`preview_start` / `preview_stop`、`render_video`、`job_status`、`cancel_job`、`list_outputs`、`read_output`、`read_log`），以及 `galcode` 导演人格与技能。

两个和宿主共处有关的注意点：

- **不改宿主的模型配置。** bundle 里没有 `agent-default-model` 覆盖，你原先选定的 provider / model 不会被冲掉。
- **不改宿主的 preset 注册表。** bundle 只声明自己的 `preset-galcode`；`agent-preset-registry` 保持宿主自己的取值。想让 Galcode 人格成为默认，需按宿主的方式自行 opt-in。

引擎路径全部以 Galcode 安装目录（`PROJECT_ROOT`，可用 `GALCODE_ROOT` 覆盖）为锚点解析，不依赖进程 cwd，所以宿主从任何工作区目录调用 `galcode_*` 工具都能正确找到 `vendor/webgal-mygo`。

### 给 LLM / 编码代理的安装指路

如果你要让 Claude Code、Codex、Cursor 等代理完成安装，可以把下面整段交给它。这里的 bundle 是**当前克隆仓库里的** `packages/dsh-galcode`，不是另一个 npm 包；`setup-app` 会用 `link:` 把它装进宿主已有的 profile。

```text
请在这台机器从源码安装 Galcode，并把 dsh-galcode 插件装入我已经存在的 dsh profile。
默认使用 web profile；如果我另外给了 profile 名字，就使用我给出的名字。

操作约束：
- 先检查 node --version 和 git --version；Node 必须满足 ^22.19 或 >=24。
- 开始下载 WebGAL 引擎或约 120MB 的 Chromium、执行 sudo、安装系统包或全局命令前，
  先说明会修改什么、下载多少内容，并征得我的同意。
- 不要删除或覆盖已有仓库，不要执行 git reset --hard / git clean。
  如果 Galcode 目录已存在，先检查 remote 和工作区状态，再让我确认如何复用。
- 不要覆盖宿主的 provider/model、agent-default-model 或 preset 注册表；
  不要伪造安装结果，不要把 API key 打印到日志里。

按这个顺序安装：
1. 如果当前没有可复用的 Galcode 源码，执行：
   git clone https://github.com/Huanuyn1/Galcode.git
   cd Galcode

2. 在仓库根目录安装与 pnpm-lock.yaml 一致的 Node 依赖：
   npx --yes pnpm@12.9.1 install --frozen-lockfile
   如果 frozen-lockfile 报错，停止并报告，不要擅自改用会重写锁文件的安装方式。

3. 确认宿主至少启动过一次、目标 profile 已存在，然后装载插件：
   node bin/galcode.js setup-app --profile web
   这个命令会执行 dsh plugin add link:...，并通过 --dump-config 自检
   mcp-galcode、preset-galcode 和 dsh-galcode。若 profile 不存在，停止并请我
   先启动宿主 App，不要自行创建一个假的 profile。

4. 安装 WebGAL 引擎、引擎依赖和 parser 构建：
   node scripts/galcode-bootstrap.mjs install
   该安装器也会在 Unix 上创建 ~/.local/bin/galcode 启动 shim；
   可用 GALCODE_BIN_DIR 指定其他位置。

5. 如果我要录制视频，先运行 ffmpeg -version。缺少 ffmpeg 时，在征得我同意后
   按系统安装，例如：
   Ubuntu / Debian: sudo apt-get update && sudo apt-get install -y ffmpeg
   macOS:           brew install ffmpeg
   Windows:         winget install Gyan.FFmpeg
   录制浏览器会在首次录制时自动下载，可用下面的命令查看状态，不要重复下载：
   node bin/galcode.js cli browser status

6. 最后验证并如实汇报：
   node bin/galcode.js doctor --advisory
   告诉我实际执行的命令、源码目录、目标 profile、插件自检结果，以及剩余的
   [MISS] / [WARN]。doctor --advisory 返回 0 不代表所有组件都已就绪。

Live2D SDK runtime 和官方模型有单独版权边界，不要把它们当普通依赖从不明来源
自动下载。缺少时只需指向 README 的“Live2D 配布与版权边界”章节，让我提供合法文件。
```

## 旧版 CLI（galcode cli）

TUI 之外，旧版命令行仍然完整保留，通过 `cli` 前缀进入（直接写 `galcode <子命令>` 也能跑，会打印一行迁移提示）：

| 命令 | 用途 |
| --- | --- |
| `galcode cli agent` | 旧版交互式 AI 导演 REPL |
| `galcode cli discuss` | 先问几个创作方向问题，再由 AI 写作 |
| `galcode cli make --theme "..." --duration 60` | 按主题生成并编译 |
| `galcode cli yolo --offline` | 不讨论直接生成；`--offline` 跑本地 demo，不需要 API key |
| `galcode cli compile story.json --out outputs/x` | 把 story JSON 编译成 WebGAL 工程 |
| `galcode cli preview outputs/x --port 3000` | 启动本地 WebGAL 预览服务器 |
| `galcode cli record outputs/x --duration 60 --fps 30` | 录制成片（自动起预览、后期混 BGM，见下文「录制视频」） |
| `galcode cli configure` | 配置旧版 CLI 用的 OpenAI 兼容接口（`OPENAI_*`，与 dsh 创作台互不影响） |
| `galcode cli index` | 索引素材目录，生成 asset-manifest.json |
| `galcode cli setup --root vendor` | 克隆 vendor 仓库（旧版语义的 setup） |
| `galcode cli download-assets` | 用 curl 断点续传下载素材包，适合不稳定网络 |
| `galcode cli install-live2d-runtime --from <dir>` | 安装 Live2D runtime 文件 |
| `galcode cli prepare-live2d` | 解压可渲染的 Live2D 模型压缩包 |

## 录制视频

```bash
galcode cli record outputs/<作品名> --duration 60 --fps 30 --out outputs/<作品名>/final.mp4
```

录制基于 pinned 的 chrome-headless-shell（Chrome for Testing 稳定版，首次录制时才下载到 `.galcode/browser/`，不会在 npm install 时下载；可用 `GALCODE_CHROME_DOWNLOAD_BASE_URL` 指定镜像源）。不给 `--url` 时会自动启动 WebGAL 预览再录制；`--duration` 缺省取编译出的故事时间线时长；录完自动把 `story.json` 里的 BGM 时间线混音进成片（对齐视频精确时长）。`make`/`yolo` 加 `--record` 可在编译后直接出片。

编译器会把每句台词/旁白转换为“文本演出 + 阻塞等待”，逐句停留取创作时长与文字动画所需时间的较大值；省略逐句时长时由程序按文本估算。顶层 `durationSec` 只是创作目标，实际录制以 `_timeline`、`_totalDurationSec`（内容时长 + 3 秒收尾）为准。录制不再每隔 4 秒猜测按键，新旧脚本仍兼容。

模式：`--mode deterministic`（默认，`HeadlessExperimental.beginFrame` 驱动虚拟帧时钟逐帧渲染，页内 rAF / performance.now / Date.now / setTimeout 统一虚拟化到帧时钟，动作与台词节奏与墙钟渲染耗时解耦，出片始终丝滑）；`--mode realtime`（ paced CDP 截图管线，墙钟节奏，机器负载高时会掉帧，仅用于快速预览）。旧的 `--capture electron|screenshot` 已被 `--mode realtime|deterministic` 取代。超时规则：realtime 为 `max(180s, duration*2+180s)`，deterministic 为 `max(180s, duration*8+180s)`；ffmpeg 已写出文件时容忍非零退出（保留半成品）。需要 ffmpeg；浏览器完整性（二进制+资源文件清单）和能力探针在录制前自检。能力探针不只是确认 CDP `HeadlessExperimental.beginFrame` 能响应，还会**真的光栅化一个三角形并用 `readPixels` 回读**——只有这样才能发现「GPU 进程已死、`beginFrame` 照样返回成功」的情况（见下文「软件渲染后端」）。完整性损坏会自动重新下载；但如果是 GPU 后端画不出图，**不会重下载**（重装同一份二进制解决不了），而是自动换后端重试，仍不行就明确报错，不会录出一段白屏视频。`galcode doctor` 可查看状态。

deterministic 有两条驱动链：默认 beginFrame（最省 CDP 往返）；宿主上 beginFrame 把浏览器进程搞崩（如 macOS 26 arm64 的 SIGTRAP）时自动回退到 vt-policy 驱动（页内虚拟时钟 + 逐帧 CDP tick + screencast 推送帧，不依赖任何 begin-frame 开关），回退结果会写进 `.galcode/browser/manifest.json` 让下次直接用。`galcode browser probe` 可忽略缓存现场重测浏览器能力。vt-policy 默认使用 screencast，静态画面复用上一帧，可用 `GALCODE_VT_CAPTURE=screenshot` 回退同步截图。

### ARM 与国内网络（手机 / 树莓派等 aarch64 主机）

Chrome for Testing 官方提供 `linux-arm64` 构建，Galcode 在 aarch64 上会自动选它，无需改代码（`detectBrowserPlatform()` 返回的枚举名 `linux_arm` 是 puppeteer 的历史命名，实际下载路径是 `linux-arm64`）。

国内网络建议先把镜像指向 npmmirror，再首次录制（**注意镜像路径是 `binaries/chrome-for-testing`，没有 `-public` 后缀**）：

```bash
export GALCODE_CHROME_DOWNLOAD_BASE_URL=https://cdn.npmmirror.com/binaries/chrome-for-testing
galcode cli record outputs/<作品名> --fps 30
```

ARM Linux 上 chrome-headless-shell 需要 NSS 运行库，缺了会报 `error while loading shared libraries: libnspr4.so`：

```bash
sudo apt-get install -y libnss3 libnspr4    # Debian / Ubuntu
```

装完用 `galcode browser probe` 确认能力探针通过（应输出 `{"ok": true}`）。注意：在**没有可用 GPU 的 aarch64 主机**上，不装系统 Mesa 时这一步会输出 `{"ok": false, "error": "WebGL is not usable: …"}`，原因见下一节。

### 软件渲染后端（SwiftShader / Mesa llvmpipe）

`chrome-headless-shell` 自带 SwiftShader（纯 CPU 光栅化），大多数机器上直接用就行。但在**aarch64 + 无 GPU** 的宿主上（手机 proot 容器、部分 ARM 开发板），SwiftShader 的 GPU 进程会在第一次真正 `drawArrays` 时被 `SIGILL` 杀掉；GPU 进程一死，WebGAL 舞台的 `#pixiCanvas` 进入 `context lost`，而**丢失上下文的 canvas 会被画成不透明白色**，正好盖住 WebGAL 的 DOM 背景层——结果是「录制跑完了、mp4 也生成了、时长也对，但画面一片白」。

这种情况可以用系统自带的 Mesa（llvmpipe，同样是纯 CPU 渲染）代替 SwiftShader。Galcode 会自动处理：

- 录制前的能力探针发现「能连上、但画不出东西」时，日志会打印
  `SwiftShader cannot rasterize WebGL here; retrying with the system Mesa (llvmpipe) backend…`，
  然后自动换 Mesa 后端重试一次；成功后把 `gpuBackend: "mesa"` 写进 `.galcode/browser/manifest.json`，**下次直接走 Mesa，不再重新踩坑**。
- 这条回退**只在 Linux 上生效**（需要系统有 EGL 栈）；macOS / Windows 行为完全不变。
- Mesa 是可选的系统库，不是 npm 依赖。Debian / Ubuntu 上装：

  ```bash
  sudo apt-get install -y libegl1 libgl1-mesa-dri libglx-mesa0
  ```

- 两个关键细节（都已内置，不需要手工配）：
  - 用 `--use-angle=gl-egl` 而不是 `gl`：后者要走 GLX、需要 X server（`DISPLAY`），前者可以 surfaceless 跑，不需要 Xvfb。
  - 必须设 `GALLIVM_PERF=nopt`：llvmpipe 的 LLVM JIT 在 aarch64 上会生成 SVE 指令（`index z1.s, #0, #1`），不支持的 CPU 直接 `SIGILL`；关掉优化 pass 退回基线 NEON 才稳。另外还需要 `--disable-gpu-compositing`，否则合成器那一步仍会丢上下文。

- 显式控制后端：`GALCODE_GPU=mesa` 强制走 Mesa；`GALCODE_GPU=turnip` 走手机硬件 GPU（见下一节）；`GALCODE_GPU=swiftshader|software|off` 强制关掉硬件加速路径；不设等于 `auto`（先试 SwiftShader，不行换 Mesa）。
- 两者都不可用时，录制会**明确报错停止**，而不是产出一段看起来成功、实际全白的 mp4。

macOS 的 realtime/vt-policy 链默认尝试 ANGLE Metal 硬件渲染，启动失败自动回退软件渲染；可用 `GALCODE_GPU=swiftshader` 强制关闭硬件加速，或用 `GALCODE_GPU=metal` 显式指定。设置 `GALCODE_RECORD_PROFILE=1` 会在日志中输出初始化、tick、CDP 帧采集、base64 解码和 ffmpeg 写入的分阶段耗时。

### 软件渲染下的录制速度与帧均匀性

纯 CPU 光栅化是填充率瓶颈：WebGAL 舞台默认 2560×1440，输出 1280×720，等于每帧光栅化 4 倍于成片的像素。三处改动都针对这个瓶颈，行为对构图**完全无影响**（舞台布局仍是 2560×1440 逻辑坐标，`#app` 照旧按 CSS 缩放）：

- **像素密度**：录制时把 PIXI renderer 的 `resolution` 降到 0.5（四分之一像素），用 `--resolution` 覆盖，`--resolution 1` 恢复原生。beginFrame 与 vt-policy 两个 deterministic 驱动都会应用（realtime 模式不应用）。WebGAL 的 `PIXI.Application` 没有开 `autoDensity`，所以 `resolution` 只改后备缓冲、元素固有尺寸会跟着变小，而舞台又不是靠 CSS 拉伸的——只降 `resolution` 会让画面缩到左上角四分之一。实现改为修补 `PIXI.Renderer.prototype.resize`：每次 resize 时设好 `resolution`，并把 `view.style.width/height` 钉回逻辑尺寸（2560×1440），因此像素密度下降但构图和显示尺寸完全不变。不改 vendor 源码、不改 `config.txt`。
- **帧均匀性**：vt-policy 的 screencast 在 `frameMs × 4` 内没等到新帧时沿用上一张图（成片表现为卡一下），并把次数记进 `staleFallbacks`；连续 stale 超过 `GALCODE_VT_STALE_LIMIT`（默认 12）则整体切到纯截图路径。**不要**在 screencast 活跃时再调 `Page.captureScreenshot` 补枪——两条读回路径并发会直接弄丢 Mesa 上下文。
- **写盘流水线**：主循环不再「渲染 → 截图 → 写 ffmpeg」三段串行，改为有界队列（默认 4 帧，`GALCODE_WRITE_WINDOW` 可调），让第 N 帧的 ffmpeg 写入与第 N+1 帧的渲染重叠。队列有界所以内存不涨，写入按序单链消费所以帧序不乱。

慢机器上如果 stale 次数明显偏高（`GALCODE_RECORD_PROFILE=1` 时日志会打印 `stale=`），说明单帧渲染已经超过 screencast 窗口。

**偶发丢上下文会自动重试**：llvmpipe 上录制的头几帧里，WebGL 上下文偶尔会被 GPU 进程丢掉（实测 8 次里 1–2 次），报 `The WebGAL stage lost its WebGL context`。这类失败不是缓慢损坏——同样的片重跑一次就好——所以 `recordProject` 会关掉旧浏览器、从第 0 帧重录，最多 3 次；每次重试都会先删掉半成品输出，绝不会把两次录制的帧拼在一起。

### Android / 手机端：容器内 Turnip + KGSL 硬件 GPU（GALCODE_GPU=turnip）

手机 proot 容器里的 headless-shell **可以**直接跑在 Adreno / Mali 上。早先认为不行，是因为「Adreno 的 userspace driver 在 Android 系统侧」这个判断只对了一半——真正卡住的是两件事：

1. 容器里的 `/dev/kgsl-3d0` 被替换成了自指符号链接，`open()` 拿不到真设备；
2. 系统自带的 `libvulkan_freedreno.so` 只编了 DRM 后端（`tu_knl_drm` / `tu_knl_drm_msm`），没有 KGSL 后端，所以即使有设备节点也接不上。

两个都解决之后，Chrome 的 ANGLE 就能在 Vulkan 上跑 Turnip：

```bash
# KGSL 版 Mesa Vulkan 驱动（与容器 glibc 2.39 对齐的 Ubuntu 构建，不是给 Android App 用的包）
export GALCODE_TURNIP_ICD=/path/to/icd/freedreno_kgsl.json
galcode doctor                            # 看 "Hardware GPU (GALCODE_GPU=turnip)" 一行
GALCODE_GPU=turnip galcode record <projectDir> --resolution 1
```

- `GALCODE_TURNIP_ICD` 也可省略，Galcode 会在 `/root/workspace/turnip-kgsl/icd/`、`/usr/local/share/vulkan/icd.d/`、`~/.local/share/vulkan/icd.d/` 下找 `freedreno_kgsl.json`。
- 只覆盖 `VK_DRIVER_FILES` 这一个环境变量，系统 ICD 目录原样保留，进程退出即失效。
- Chrome 参数只要 `--use-angle=vulkan --in-process-gpu`；**`--in-process-gpu` 是必须的**——独立 GPU 子进程在 proot 下会因 seccomp/namespace 缺失 `exit_code=7` 反复崩溃，ANGLE 随后静默退回 SwiftShader。
- `GALCODE_GPU=turnip` 是显式 opt-in，不会被自动选中；开录前会读一次 renderer 字符串，不是 `Turnip/Adreno` 就直接报错，不会花几分钟渲完才发现跑在软件上。
- 实测（240 帧，Adreno 750）：0.5x 密度 16.7s（软件 33.5s），原生 1x 12.0s（软件 50.3s）。**上硬件后不要再用 `--resolution 0.5` 省时间**，原生分辨率反而更快。

### Android / 手机端：用本机 Chrome 的硬件 GPU 录制（--browser-url）

手机 proot 容器里的 headless-shell **摸不到 Android 的 GPU 驱动**（Adreno / Mali 的 userspace driver 在 Android 系统侧），所以容器里只有 SwiftShader / llvmpipe 两条软件路径，350ms+/帧就是天花板。想让高通 / 联发科的 GPU 出工，正路是**借本机 Android Chrome 渲染、CDP 取帧**：`--browser-url` 让 Galcode 连上一个已经在跑的 Chrome，而不是自己启动 headless-shell。

```bash
# 1. 手机开开发者选项 + 无线调试（Android 11+），在 Termux 里配对本机 adb：
adb pair localhost:<配对端口>
adb connect localhost:<连接端口>
# 2. 把 Android Chrome 的 DevTools socket 转发到本机 9222：
adb forward tcp:9222 localabstract:chrome_devtools_remote
# 3. 打开 Android Chrome（任意页面），保持它在前台、屏幕常亮。
# 4. 在 proot 容器里录制（也可以设 GALCODE_RECORD_BROWSER_URL 省掉这个参数）：
galcode record outputs/<作品名>/build --browser-url http://127.0.0.1:9222 --resolution 1
```

连接模式下的行为差异（都是自动的，不用手工配）：

- 录制前先用 `probeRecorderRaster` **真画一个三角形并截图回读**，验证 GPU 通路和「tab 在前台」这两个前提；`galcode browser probe --browser-url http://127.0.0.1:9222` 可单独做这项检查。
- 强制走 vt-policy 驱动 + 同步 `Page.captureScreenshot`（connected Chrome 不开 begin-frame 控制），默认 fps 降为 24。
- 不下载、不启动 headless-shell；结束时只 `disconnect`，**不会关掉用户的 Chrome**。
- tab 在默认（持久）BrowserContext 里创建，避开 Android Chrome 秒删 incognito 页导致的 `Target closed`。
- 只接受 loopback 地址（127.0.0.1 / localhost / [::1]），防止把 CDP 端口暴露到局域网。

两个手机端特有的注意点：

- **切后台或息屏会失败**：Chrome 停止绘制后 3 秒即报错（`Chrome stopped painting…`）。录长片前把屏幕超时调长，别让系统自动锁屏。
- **编码仍是 x264 软编**：proot 的 glibc 环境加载不了 Android 的 MediaCodec。GPU 化之后 720p24 veryfast 软编在手机 SoC 上够用，硬编留作后续优化。GPU 上建议 `--resolution 1` 恢复原生像素密度（MCP `galcode_render_video` 对应参数 `resolution` / `browserUrl`）。

Live2D 运行时补丁：预览/录制启动时会幂等地给 `pixi-live2d-display-webgal` 打两个补丁——(1) `CubismModel` 不再缓存参数/部件的 TypedArray 视图（asm.js 堆增长会换掉底层 ArrayBuffer，缓存视图会静默失效、模型冻在默认姿态）；(2) `live2dcubismcore.min.js` 初始堆 16MB → 256MB（加载期不再触发堆增长）。若自行更新这两个依赖需确认补丁仍适用（`galcode doctor`/preview 日志会提示）。

## MCP 服务器

Galcode 同时是一个本地 MCP 服务器（`galcode-mcp`），可以接入 Claude Desktop、Codex、Cursor 等支持 MCP 的宿主。TUI 里的 agent 用的也是这一套工具。

启动：

```bash
npm run mcp
# 或
node ./bin/galcode-mcp.js
```

Claude Desktop 配置示例（npm 全局安装后 `galcode-mcp` 在 PATH 上）：

```json
{
  "mcpServers": {
    "galcode": {
      "command": "galcode-mcp"
    }
  }
}
```

工具：

| 工具 | 用途 |
| --- | --- |
| `galcode_validate_story` | 校验 story JSON 的结构、素材 id、动作/表情 |
| `galcode_compile_story` | 把 story JSON 编译成 WebGAL 工程（不启动预览） |
| `galcode_preview_start` | 以后台任务启动本地预览服务器，返回 URL |
| `galcode_preview_stop` | 停止预览服务器 |
| `galcode_render_video` | 以后台任务录制成片（等价 `galcode cli record`；返回 jobId） |
| `galcode_job_status` | 查询预览/录制任务状态（含服务重启前的历史任务） |
| `galcode_cancel_job` | 取消进行中的任务；录制任务会优雅收尾并保留半成品 |
| `galcode_list_outputs` | 列出已生成的作品目录 |
| `galcode_read_output` | 读取作品的 story.json、start.txt 或 README |
| `galcode_read_log` | 读取预览任务日志或项目内其他日志 |

资源：`galcode://characters`（角色表）、`galcode://assets`（素材清单摘要）、`galcode://story-schema`、`galcode://webgal-rules`、`galcode://style-guide`、`galcode://workflow-guardrails`（录制/预览操作防呆规则）、`galcode://examples`、`galcode://runtime-status`。另有四个提示词模板：`galcode_write_story_json`、`galcode_revision_pass`、`galcode_fix_validation_errors`、`galcode_preview_debug`。

注意：MCP 服务器以自身安装目录为项目根（素材索引和 `outputs/` 都锚定在那里）。版权边界：MCP 只暴露素材元数据和运行状态，不把 Live2D SDK/runtime、官方模型、贴图等文件内容作为 resource 输出。

## 输出目录

```text
outputs/<作品名>/
├── story.json             # AI 写的剧本（含时间线）
├── asset-manifest.json    # 本次编译用的素材清单
├── title.txt / description.txt
├── preview.html           # 无引擎时的极简回退预览
├── final.mp4              # `galcode record` 录制的成片（含 BGM 混音）
├── README.md              # 该作品的说明
└── game/                  # WebGAL 工程
    ├── scene/start.txt
    ├── background/ bgm/ figure/live2d/ ...
    └── template/          # Bang Dream 手游风格主题
```

## 项目结构

```text
bin/galcode.js             入口分发：TUI / setup / setup-app / doctor / cli 旧命令
bin/galcode-mcp.js         MCP 服务器入口
src/dsh-profile.mjs        dsh profile 初始化、启动、doctor
src/galcode.js             旧版 CLI 核心
src/live2d-directing.mjs   Live2D 能力索引、语义动作解析与兼容性检查
src/story-timing.mjs       逐句阅读时长、统一时间线与总时长计算
src/recorder/              视频录制：浏览器运行时管理、帧采集（realtime/deterministic）、BGM 混音
src/mcp/server.mjs         MCP 服务器实现
packages/dsh-galcode/      dsh bundle：cordis.patch.yml、presets/、skills/
scripts/galcode-bootstrap.mjs  跨平台安装器（下载 WebGAL 引擎等）
themes/                    WebGAL 主题包
figure/                    素材目录；官方 Live2D 模型需用户自行补齐
vendor/webgal-mygo/        WebGAL 引擎（gitignore，安装器下载）
test/                      vitest 测试
.galcode/                  本地运行时状态（prompt 覆盖、live2d 缓存、MCP 任务日志）
```

## 测试与 CI

```bash
pnpm install
pnpm test
```

GitHub Actions 在 Windows / macOS / Linux 三平台 × Node 22 / 24 矩阵上跑单元测试和 CLI 冒烟（`galcode --help`、`galcode doctor --advisory`、`galcode cli yolo --offline` 并校验编译产物），见 `.github/workflows/ci.yml`。

## 从源码开发

```bash
git clone https://github.com/Huanuyn1/Galcode.git
cd Galcode
pnpm install
node scripts/galcode-bootstrap.mjs install   # 补齐 WebGAL 引擎
node bin/galcode.js                          # 等价于全局安装后的 galcode
```

仓库根目录的 `./galcode`（macOS/Linux）和 `galcode.bat`（Windows）是等价的启动 shim。`npm link` 之后即可在任意目录使用 `galcode`。

## 上游与许可证

Galcode 自身代码遵循 MIT 许可证。

本项目使用 WebGAL 作为视觉小说运行与预览引擎，并会在安装流程中自动准备 WebGAL / webgal-mygo 相关文件与依赖：

- WebGAL: https://github.com/OpenWebGAL/WebGAL
- webgal-mygo: https://github.com/boomwwww/webgal-mygo

WebGAL / webgal-mygo 遵循其上游许可证。Galcode 不是 WebGAL 引擎本体，也不是 Live2D SDK 或官方角色素材的再发行项目。

Live2D SDK runtime 文件（例如 `live2d.min.js`、`live2dcubismcore.min.js`）以及官方 Live2D 模型、动作、贴图等文件（例如 `.moc`、`.mtn`、`model.json`、`texture_*.png`）由对应权利方版权所有，不能直接内置在公开仓库或公开发行包里。需要完整文件的用户，请移步作者 B 站账号观看本项目介绍视频，并按视频里的进群方式获取；获取后也请仅在授权范围、个人学习交流或非商业同人实验中使用。

## GUI 时代存档

v0.1 时代的 Electron GUI、原生双击 launcher 和 Electron 录制技术栈已经整体移除，完整代码存档在 [`legacy/v0.1-gui`](https://github.com/Huanuyn1/Galcode/tree/legacy/v0.1-gui) 分支。v0.2 起 Galcode 以 dsh TUI 为主体；视频录制随后基于 Chromium（chrome-headless-shell + CDP）重新回归，见上文「录制视频」与路线图（[ROADMAP.md](ROADMAP.md)）。
