# Changelog

## [Unreleased]

### 录制（Android 硬件 GPU）

- 新增 `GALCODE_GPU=turnip`：已在一加 Ace 3 Pro（Adreno 750）的 DSH Go 容器内验证。需要容器能打开真正的 `/dev/kgsl-3d0`，并提供带 KGSL 后端的 Turnip 驱动；不代表支持 Mali 或所有 Android 设备。
- 新增 `src/recorder/turnip.mjs`：解析 KGSL 版 Mesa Vulkan ICD（`GALCODE_TURNIP_ICD` 或内置候选路径）、真 `open()` 一次 `/dev/kgsl-3d0`（proot 下常见 stat 成功而 open 被拒）、生成最小 Chrome 参数集、判定 renderer 是否真在硬件上。只覆盖 `VK_DRIVER_FILES`，不碰系统 ICD 目录。
- Chrome 启动配置包含 `--use-angle=vulkan --in-process-gpu`；`--in-process-gpu` 不可省——独立 GPU 子进程在 proot 下因 seccomp/namespace 缺失 `exit_code=7` 反复崩溃，ANGLE 会静默退回 SwiftShader。
- `GALCODE_GPU=turnip` 为显式 opt-in，不可用时立即报错而不是静默降级；开录前读一次 renderer 字符串，非硬件直接失败，避免几分钟后才发现跑在软件上。
- `galcode doctor` 新增 `Hardware GPU (GALCODE_GPU=turnip)` 一行，区分「驱动缺失」与「设备节点打不开」两种故障。
- 实测 240 帧：0.5x 密度 16.7s（llvmpipe 33.5s），原生 1x 12.0s（llvmpipe 50.3s）。硬件开原生比软件开 0.5x 还快，上硬件后不必再降分辨率。
- README 与 `recording-on-android` skill 同步修正「容器内摸不到 Android GPU 驱动」的旧结论。

### 录制（字幕与虚拟时钟同步）

- 修复 `deterministic` 模式下字幕逐字淡入与画面不同步：WebGAL 的每个字是一个 `<span>`，靠 CSS `animation: TextDelayShow` + inline `animation-delay` 淡入，**CSS 动画走真实时间轴，不随虚拟帧时钟**。慢机上（llvmpipe 每帧真实耗时约为虚拟帧的 17 倍）字幕会超前十几倍，快机上几乎贴合——所以这不是 GPU 缺陷，而是虚拟时钟只接管了 rAF。
- `vt-policy.mjs` 的 `installExternalFrameClock` 现在会在每帧 rAF drain 之后、`waitForPaint` 之前，把当前所有 `TextDelayShow` 动画的 `currentTime` 对齐到虚拟时钟（首次见到某个 animation 时先 `pause()`）。定位字符 span 用的是四个选择器并列——WebGAL 的 CSS Modules 会把可读类名哈希成 `css-18lms89`，真正留在 DOM 里的字面量只有手写的 `Textelement_start`（**大写 T**），只用 `[class*='textElement']` 会零命中，同步逻辑等于没启用。
- 虚拟起点按**动画对象**记（`WeakMap`）：每个 `TextDelayShow` 动画第一次被看到时记住当时的虚拟时间，之后 `currentTime = 虚拟现在 - 自己的起点`。WebGAL 的 `animation-delay` 是相对「这一段文字出现的时刻」算的（拼接对话里新一段的 delay 从 0 重新算），所以后出现的动画必须有自己的起点；用文字内容当 key 会把重建的同一句文本误判成同一批。

### 录制（BGM 后混）

- 场景级 BGM 现在能在录制结束后自动混入，且**不重编码视频**（`-c:v copy`）：`compileStory` 用同一批事件既产出 WebGAL 的 `bgm:` 指令、又产出 `story.bgm[]` 时间表（新增 `src/bgm-timeline.mjs`），两者不会漂移；`bgm:none` 与 `stop: true` 都记为停播点，同一文件停后再播是两条独立条目。
- `mix-bgm.mjs` 修了两处错误：源内偏移（`atrim`）与成片时间轴入场（`adelay`）此前混为一谈，导致 BGM 从第 0 秒就铺满；`amix` 默认按输入数量归一化并在最短输入结束时截断，导致后半段无声。现在每轨 `atrim` 取源内区间、`adelay` 放入场时间、`apad` 补到全长，`amix=...:normalize=0`，末尾再按成片时长精确裁齐。
- 编译产物里的 BGM 引用改为工程相对路径（`game/bgm/<name>`），不再把宿主机绝对路径写进 `story.json`，编译目录拷到别的设备仍然有效。

### 修复（#9 审阅）

- **停播淡出不再提前**：`bgm:none -enter=N` 在 WebGAL 里是从指令那一刻起再淡出 N 秒，此前时间表把 `endSec` 定在停播点、淡出又落在窗口最后 N 秒，成片里配乐会比预览早 N 秒淡完（片尾尤其明显：脚本结尾是 `bgm:none -enter=2000` + `wait:3000`）。现在 `endSec` 是真正无声的时刻，淡出起点正好落在停播指令上；时间表按成片总时长收尾，尾巴才落得进片尾 3 秒。被新曲目顶掉时仍然硬切。
- **字幕虚拟起点按动画对象记**：原先整批共用一个起点，只要旧批次的动画对象还活着就沿用。换句时新旧动画同时在 DOM 里会让新句直接跳过淡入，旧句被清掉后起点又重置成「现在」，已显示的字会重播一次淡入。
- Turnip 的内置 ICD 候选去掉 `/root/workspace/turnip-kgsl/icd/` 这条某台机器上的路径，其它位置用 `GALCODE_TURNIP_ICD` 指定。
- `GALCODE_GPU=turnip` 配 `--browser-url` 时打印一行说明：渲染由外部浏览器负责，本次不启用 Turnip 也不校验 renderer（原先会静默忽略）。
- BGM 静音基轨改用配乐的采样率（新增 `probeAudioSampleRate`），此前固定 44.1k，会把 48k 的配乐重采样掉。


## [1.2.0] — 2026-12-02

### 装进已有宿主（DSH-Go / 自带 profile 的应用）

- 新增 `galcode setup-app`（`galcode app` 为其别名）：把 `dsh-galcode` bundle `link:` 进宿主自管的 profile（默认 `web`）并写进 `dsh.profile.bundles`，然后用 `dsh --profile <p> --dump-config` 自检 `mcp-galcode` / `preset-galcode` 是否真的组合进去。幂等，可重复运行。`setup` 仍面向 Galcode 自管的 TUI profile。
- `setup` 里安装 `@deepseek-harness-tui/dsh-tui` 改为 best-effort：宿主（DSH-Go）没有该包时不再让整个 profile 初始化失败，`profileReadiness` 的必需项也只保留 bundle 本体。
- `cordis.patch.yml` 改为宿主中立：删除 `agent-default-model` 覆盖，不再冲掉宿主配置的 provider/model；`dsh-tui-agent-preset-registry` 覆盖保留但注明只在桌面 profile 生效，官方 Web app 的 `agent-preset-registry` 一律不动。文件里写明了 `disabled` 不能用作条件化开关的原因（`dsh-app-boot` 用 `target[key] = value`，`disabled` 会禁用目标插件本身）。
- `mcp-galcode` 的命令解析改成「第一个存在的候选胜出」：`$GALCODE_MCP_SERVER` → `<bundle>/bin/galcode-mcp.js` → `<bundle>/../../bin/galcode-mcp.js`（本仓库 `packages/dsh-galcode/` 的布局）→ PATH 上的 `galcode-mcp`。这样 `link:` 安装从 GUI 宿主（PATH 里没有本仓库）也能拉起 stdio 服务器；统一走 `process.execPath`，Windows 上无需 shell 即可 spawn。
- `src/galcode.js` 不再在 import 时 `process.chdir(PROJECT_ROOT)`，改为 `main()` 里的 `ensureProjectCwd()`：宿主应用导入该模块时不会被悄悄改掉工作目录。引擎/vendor 路径改由 `resolveEngineDir()` / `resolveVendorRoot()` 锚定到 `PROJECT_ROOT`（可用 `GALCODE_ROOT` 覆盖），宿主从任何工作区调用 `galcode_*` 工具都能找到 `vendor/webgal-mygo`。`isProjectRoot()` 增加 packed install 分支（`package.json` 的 `name === "galcode"` 且声明 bin 即认可）。

### 录制（白底 / 首帧）

- 修复整片白底：三处根因都在标题页交互与 WebGL 上下文探测上。(1) 标题页三层全屏遮罩（`.title-enter__container`、`.title-enter-container__center-text`、`.html-body__title-enter`）带 `pointer-events: auto`，`page.mouse.click()` 全部落在遮罩上，菜单按钮只收到 hover，剧目从未开始却误报「Entered the story」——改为隐藏遮罩后在页内精确匹配「开始游戏」并派发完整事件序列。(2) `isTitleVisible` 旧实现要求元素 `children.length === 0`，而真实按钮是有子节点的 wrapper（文本节点 rect 为 0x0），导致判定恒 false 提前退出——改为按元素精确文本匹配并过滤过小 rect；标题页判定也改为逐元素匹配，避免把剧情里的「回想/LOG」按钮误判成标题页而中途中止。(3) `ensureWebGLContextReady` 的 24 秒轮询在 headless SwiftShader 下恒为 lost，等待期间 WebGAL 退回主菜单清空 `#ebg`——换成一次性 `probeWebGLContext()` + `activateDomStage()` 隐藏失效 canvas、揭示 DOM 背景层。
- 修复每片首帧白帧：`Page.startScreencast` 最初几帧仍是改动前的合成面，`captureViaScreencast` 现在等到首个帧后再 `sleep(600)` 丢弃陈旧缓冲、循环等新帧（3 秒上限）才开始计时；`frames === 0 && latest` 时兜底写一帧，中止也能留下可播放文件。
- `prepareWebGALPage` 增加 WebGAL 根元素探测（`#ebg` / `.App` / `#pixiCanvas` / `.html-body__title-enter`），非 WebGAL 页面直接跳过标题绕过逻辑，不再给普通页面白等 30 秒。
- 验收：20 秒成片 600 帧逐帧统计白帧为 0；测试 145 passed / 1 skipped。

### ARM 与国内网络

- README 新增 aarch64 宿主说明：Chrome for Testing 的 `linux-arm64` 构建开箱可用，国内镜像指 `https://cdn.npmmirror.com/binaries/chrome-for-testing`（注意没有 `-public` 后缀），ARM Linux 需 `libnss3 libnspr4`。

### 录制（软件渲染后端与像素密度）

- 无 GPU 主机不再录出白屏：aarch64 + proot 上 `chrome-headless-shell` 自带的 SwiftShader 会在第一次 `drawArrays` 时杀掉 GPU 进程，`#pixiCanvas` 进入 context lost 后画成不透明白色、盖住 WebGAL 的 `#ebg` 背景层，而成片「看起来成功」。`probeWebGLCapability()` 现在真的光栅化一个 128×128 三角形并 `readPixels` 回读，探针失败时自动改用系统 Mesa（llvmpipe，`--use-angle=gl-egl` + `GALLIVM_PERF=nopt` + `--disable-gpu-compositing`），并把 `gpuBackend: "mesa"` 记进 manifest 供下次直接复用。既无可用 SwiftShader 又无 Mesa 时**明确报错停止**，而不是产出一段全白 mp4。`PROBE_VERSION = 2` 让旧 manifest 里不可信的 `probeOk: true` 原地重探一次（不重新下载 274 MB）。
- 偶发丢上下文自动重试：llvmpipe 上录制头几帧偶尔丢 WebGL 上下文，`recordProject` 在 `!browserUrl` 且错误匹配 `/lost its WebGL context/i` 时关掉浏览器、删掉半成品、从第 0 帧重录，最多 3 次；每次尝试开头都会清空输出，因此不可能把两次录制拼在一起。
- 修复 `--resolution` 之前从未生效：`window.__PIXI_APP__` 的赋值早于 `evaluateOnNewDocument` 注入的 trap，setter 一次都没被调用，`renderer.resolution` 恒为 1。改为修补 `PIXI.Renderer.prototype.resize`，并在 `resize` 之后显式把 `view.style.width/height` 钉回逻辑尺寸——WebGAL 的 `PIXI.Application` 没有开 `autoDensity`，只降 `resolution` 会让画面缩到左上角四分之一、其余黑边。默认 `resolution = 0.5`（四分之一像素，构图不变），`--resolution 1` 恢复原生。
- 新增 `GALCODE_MESA_EXTRA_ARGS` 环境变量，用于向 Mesa 后端透传额外的 Chrome 参数。
- `galcode browser probe` 尊重安装时已选定的后端（读 manifest 的 `gpuBackend`），不再在 Mesa 可用的主机上用默认 SwiftShader 误判失败。
- 文档：README 新增「软件渲染后端」「软件渲染下的录制速度与帧均匀性」两节，记录改动理由、影响面与验证数据（120 帧 62.97s、480 帧帧间隔全 41.7ms）。

### 录制（审阅修复与 Android Chrome 硬件加速）

- **探针异常不再放行**：`probeWebGLCapability` 自身崩溃（tab crashed、CDP 断开）此前被 `.catch()` 吞成「跳过但通过」，会把死掉的 GPU 后端放行进录制、且永远触发不了 Mesa 回退。现在一律按 GPU 后端失败处理，走 Mesa 回退或明确报错。
- **显式 `GALCODE_GPU` 优先于 manifest 记忆**：`gpuBackend: "mesa"` 的记忆只在未设 `GALCODE_GPU` 时生效，排查时可真正强制 SwiftShader。
- **Mesa 回退只针对 GPU 后端失败**：下载/网络错误不再触发一遍无谓的完整重装；首装与修复流程里 GPU 探针失败立即带标记抛出，不再重下 274 MB 才换后端。
- **`--resolution` 对 beginFrame 驱动同样生效**（此前仅 vt-policy）：`installRenderResolution` 移到 `webgal-page.mjs` 供两个 deterministic 驱动共用；MCP `galcode_render_video` 新增 `resolution` 参数。
- **混音异常不再可能带走干片**：`mixBgm` 之外的任何意外异常也只告警、无声版照常落盘（此前 tempDir 清理会连干片一起删掉）。
- **文档：README 新增「Android / 手机端：用本机 Chrome 的硬件 GPU 录制」**——无线调试 `adb forward` 步骤、connected 模式行为差异（vt-policy + 同步截图、默认 fps 24、不关用户 Chrome、仅 loopback）、前台/常亮要求与 x264 软编边界。
- 测试：新增 5 个回归用例（探针崩溃按 GPU 失败处理、显式 env 优先、非 GPU 错误不重试、首装 GPU 失败不重下载、混音异常保干片），本机 21 files / 159 passed 1 skipped，CI record smoke 本机复跑 PASS。

## [1.1.0] — 2026-10-27

### DSH 与创作编排

- 按官方规范改用 `dsh plugin --profile galcode add` 创建和维护 profile/bundle，补充 `engines.dsh`，保留用户已有依赖、加载顺序和 patch 配置。
- 为主要角色补充写作约束；新增角色弧线、场景目标/阻力/转折/离场状态与台词潜台词，生成前增加人物和因果复核。
- chara Live2D 新增真实能力目录和语义 `acting`：独立身体动作、表情、视线和强度，支持参数覆盖校验及安全的跨角色动作解析。

### 录制

- 用编译后的逐句时间线驱动 WebGAL 推进，不再每 4 秒猜测按键；LLM 的目标时长与实际录制时长分离，支持程序估算阅读时长。
- macOS 的 realtime/vt-policy 链默认尝试 ANGLE Metal 硬件渲染，vt-policy 默认使用 screencast 推送帧，同步截图保留为回退。
- 修复 ffmpeg 与浏览器关闭后看门狗计时器未取消导致的约 17 秒无效退出等待。
- 新增录制分阶段性能日志；本机 5 秒 720p60 Live2D 验收从 38.54 秒采集降至 5.27 秒，总耗时从 87.62 秒降至 7.62 秒。
- 测试扩展至 139 项（含 1 个既有跳过项），覆盖 DSH 安装、语义演出、时间线、录制驱动与进程清理。

## [1.0.0] — 2026-10-22

首个正式版。Galcode 现在是一个以 dsh(DeepSeek Harness)为主体的终端二创工作室:对话写剧本 → 编译 WebGAL 工程 → 浏览器预览 → 确定性录制出 mp4。

### 亮点

- **dsh TUI 创作台**:裸 `galcode` 直接进创作台;AI 导演挂 Galcode 人格、四个技能和全套 MCP 工具,模型配置完全由 dsh 管理(DeepSeek 官方 API,无本地模型/GPU 要求)。
- **确定性录制(默认)**:`HeadlessExperimental.beginFrame` 驱动虚拟帧时钟,逐帧渲染,掉帧与机器负载解耦;realtime 仅作快速预览。
- **external-clock 回退驱动**:beginFrame 在部分宿主(macOS 26 arm64)会把浏览器进程 SIGTRAP 掉,录制器自动走 beginFrame → `--no-sandbox` → external-clock 的崩溃回退阶梯并记忆结果;`galcode cli browser probe` 可现场重测。
- **Live2D 修复**:新版 chara 包(Cubism 5)模型的"冻结"问题修复——asm.js 堆增长会把 pixi-live2d-display 缓存的参数视图甩进死 buffer;现在核心初始堆 256MB + 视图每次现取,预览/录制启动时自动幂等打补丁。
- **视线编排**:编译期 gaze pass,听者看向说话人、说话人面向观众,支持 25 个角色 × 214 个模型 × 跨角色共享表情动作库。
- **沙箱/下载自愈**:录制浏览器完整性校验 + 能力探针 + 失败自动重下;宿主沙箱杀 Chrome 时自动 no-sandbox 重试。
- **MCP 服务器**:`galcode-mcp` 可接入任何 MCP 宿主;工具/资源/提示词模板全套,新增 `galcode://workflow-guardrails` 防呆规则。
- 三平台(Windows/macOS/Linux)× Node 22/24 CI;vitest 测试套件 119 项。

### 说明

- GUI 时代(v0.1 Electron)代码存档于 `legacy/v0.1-gui` 分支。
- Live2D SDK runtime 与官方模型为版权素材,不随包分发,获取方式见 README。

## [0.2.0] — 2026-10

- GUI 弃用,转为 dsh TUI 应用;移除 Electron 录制技术栈。
- MCP 服务器、pnpm workspace、vitest、三平台 CI。
- 浏览器预览取代本地录制出片。

## [0.1.0] — GUI 时代

- Electron GUI + 旧录制方案(存档于 `legacy/v0.1-gui`)。
