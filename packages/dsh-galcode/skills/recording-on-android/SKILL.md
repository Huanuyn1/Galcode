---
name: recording-on-android
description: 在 Android 手机上用已验证的 Adreno 750 硬件 GPU 录制 WebGAL 成片 — 容器内 Turnip + KGSL 通路（GALCODE_GPU=turnip），含驱动准备、renderer 校验与常见故障。
whenToUse: 用户要在手机上录片、嫌容器里软件渲染太慢、想知道容器内能不能用真 GPU、或 GALCODE_GPU=turnip 报错需要排查时。
---

# 在 Android 上录片

容器内的 headless Chrome **可以**直接跑在手机硬件 GPU 上，不需要借本机 Chrome，也不需要 adb。

```bash
export GALCODE_TURNIP_ICD=/path/to/icd/freedreno_kgsl.json
galcode doctor                     # 看 "Hardware GPU (GALCODE_GPU=turnip)" 一行
GALCODE_GPU=turnip galcode record <projectDir> --resolution 1
```

## 为什么以前认为不行

「Adreno 的 userspace driver 在 Android 系统侧」这个判断只对了一半。真正卡住的是两件事：

1. 容器必须能打开真正的 `/dev/kgsl-3d0` 字符设备；仅看到路径或普通文件不足以证明驱动可用；
2. 系统自带的 `libvulkan_freedreno.so` 只编了 DRM 后端（`tu_knl_drm` / `tu_knl_drm_msm`），没有 KGSL 后端，即使有设备节点也接不上。

## 前提三件事，缺一不可

1. **`/dev/kgsl-3d0` 能真正 open**。proot 容器里常见「stat 得到、open 被拒」，所以必须真的 open 一次，不能只看文件存在。
2. **KGSL 版 Mesa Vulkan 驱动**。用 `lfdevs/mesa-for-android-container` 的 `ubuntu_noble_arm64` 构建（与容器 glibc 2.39 对齐，**不是给 Android App 用的包**）。解包后把 `library_path` 写成绝对路径，**只用 `VK_DRIVER_FILES` 指向它**，不要动系统 `/usr/share/vulkan/icd.d/`。
3. **Chrome 加 `--in-process-gpu`**。独立的 GPU 子进程在 proot 下会因 seccomp/namespace 缺失 `exit_code=7` 反复崩溃；进程内 GPU 才活得下来。

`GALCODE_TURNIP_ICD` 可省略，Galcode 会在 `/usr/local/share/vulkan/icd.d/`、`~/.local/share/vulkan/icd.d/` 等候选路径下找 `freedreno_kgsl.json`。

## 显式 opt-in，且会校验

`GALCODE_GPU=turnip` **不会被自动选中**：参数全对但 GPU 进程起不来时 ANGLE 会静默退回 SwiftShader，那样的录制看着正常、速度却是软件速度。所以：

- 后端不可用（没有 ICD 或设备节点打不开）时**开录前直接报错**，不会静默降级；
- 可用时先读一次 renderer 字符串，不是 `Turnip/Adreno` 就直接失败，不会花几分钟渲完才发现跑在软件上。

## 实测（240 帧，Adreno 750）

| 后端 | `--resolution 0.5` | `--resolution 1` |
| --- | --- | --- |
| Turnip（硬件） | 16.7s | 12.0s |
| llvmpipe（软件） | 33.5s | 50.3s |

硬件开原生分辨率比软件开 0.5x 还快，所以**上硬件后不要再降分辨率**。

## 必须提前告诉用户的坑

- **编码仍是 x264 软编**：proot 的 glibc 加载不了 Android MediaCodec，GPU 只加速渲染不加速编码。720p24 veryfast 够用。
- **驱动要自己准备**：Galcode 只做显式启用和校验，不自动下载第三方驱动包。
- **慢机丢帧**：screencast 偶尔会错过窗口，日志里出现 `N frame(s) missed the screencast window and were encoded from the previous image`；少量属正常，占比高说明该降分辨率或缩短片子。

## 排查顺序

1. `galcode doctor` 看 `Hardware GPU (GALCODE_GPU=turnip)` 一行——它区分「驱动缺失」与「设备节点打不开」两种故障。
2. 报 `ANGLE 退回了软件渲染` 说明 ICD 被识别但 GPU 进程没起来，优先检查 `--in-process-gpu` 是否生效。
3. 报 `本机没有可用的硬件 GPU 后端` 说明 ICD 路径或设备节点有问题，先确认 `/dev/kgsl-3d0` 真的能 open。
