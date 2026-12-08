import fssync from "node:fs";
import path from "node:path";
import os from "node:os";

// Android 上的硬件 GPU 后端。
//
// 历史前提（现已不成立）：容器里的 headless Chrome 摸不到 Android 的 GPU
// 驱动，所以只有 SwiftShader / llvmpipe 两条软件路径。真机实测推翻了这个
// 前提 —— 只要同时满足三件事，Chrome 就能跑在 Adreno 上：
//
//   1. /dev/kgsl-3d0 能打开（KGSL 内核驱动是 Android GPU 的唯一入口）；
//   2. 有一份带 KGSL 后端的 Mesa Vulkan 驱动（Ubuntu 自带的 freedreno 只有
//      DRM 后端，打不开 KGSL，必须用 mesa-for-android-container 的构建）；
//   3. Chrome 用 `--in-process-gpu` 启动 —— 独立的 GPU 子进程在 proot 下会
//      因为 seccomp/namespace 缺失 exit_code=7，进程内 GPU 才活得下来。
//
// 三条都满足时 ANGLE 报 `ANGLE (Qualcomm, Vulkan 1.4.x (Turnip Adreno ...))`，
// 否则静默退回 SwiftShader —— 所以这里必须显式验证，不能只看参数生效。

export const TURNIP_ICD_ENV = "VK_DRIVER_FILES";

// Turnip 构建的常见落地位置。用户手工装的、我们引导装的都覆盖。
const DEFAULT_ICD_CANDIDATES = [
  "/root/workspace/turnip-kgsl/icd/freedreno_kgsl.json",
  "/usr/local/share/vulkan/icd.d/freedreno_kgsl.json",
  path.join(os.homedir(), ".local/share/vulkan/icd.d/freedreno_kgsl.json")
];

const KGSL_NODE = "/dev/kgsl-3d0";

// Chrome 走 Turnip 的最小参数集（实测：少任何一个都退回 SwiftShader）。
// 刻意不写 --use-gl=angle / --disable-gpu-sandbox：实测多余，且后者会削弱
// 其它平台的隔离。--in-process-gpu 是 proot 下的必要条件，不能省。
export function turnipBackendArgs(env = process.env) {
  const extra = String(env.GALCODE_TURNIP_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
  return [
    "--use-angle=vulkan",
    "--enable-features=Vulkan",
    "--in-process-gpu",
    "--ignore-gpu-blocklist",
    ...extra
  ];
}

export function turnipBackendEnv(env = process.env) {
  const icd = resolveTurnipIcd(env);
  if (!icd) return null;
  // 只覆盖 VK_DRIVER_FILES 这一个变量：系统 ICD 目录保持原样，录制结束进程退出
  // 即失效，不会污染宿主上其它 Vulkan 程序。
  return { ...env, [TURNIP_ICD_ENV]: icd };
}

// 解析 Turnip ICD：显式 GALCODE_TURNIP_ICD 优先，其次是已知落地位置。
// 返回 null 表示这台机器没有可用的 Turnip，调用方应保持原后端。
export function resolveTurnipIcd(env = process.env) {
  const explicit = String(env.GALCODE_TURNIP_ICD || "").trim();
  if (explicit) return fssync.existsSync(explicit) ? explicit : null;
  const candidates = DEFAULT_ICD_CANDIDATES;
  for (const candidate of candidates) {
    if (fssync.existsSync(candidate)) return candidate;
  }
  return null;
}

// KGSL 设备节点是否真的能打开。proot 里常见「stat 得到、open 被拒」，
// 所以这里必须真的 open 一次，不能只看 existsSync。
export function kgslDeviceOpenable() {
  try {
    const fd = fssync.openSync(KGSL_NODE, "r");
    fssync.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

// 综合判断：这台机器现在能不能走 Turnip。
// `requireKgsl=false` 用于显式指定了 ICD 的场景（用户可能用别的路径接 GPU）。
export function turnipBackendAvailable({ env = process.env, requireKgsl = true } = {}) {
  if (process.platform !== "linux" || process.arch !== "arm64") return false;
  if (!resolveTurnipIcd(env)) return false;
  if (requireKgsl && !kgslDeviceOpenable()) return false;
  return true;
}

// 从 ANGLE 的 renderer 字符串判断是否真的落在 Adreno 上。
// 这是唯一可信的判据：参数全对但 GPU 进程挂了，renderer 依然是 SwiftShader。
export function isHardwareRenderer(renderer) {
  const text = String(renderer || "");
  if (!text) return false;
  if (/swiftshader|llvmpipe|software/i.test(text)) return false;
  return /turnip|adreno|mali|powervr|xclipse/i.test(text);
}

// 给 doctor / 日志用的一句话描述。
export function describeTurnipBackend({ env = process.env } = {}) {
  const icd = resolveTurnipIcd(env);
  if (!icd) return "turnip: 未找到 KGSL 版 Mesa Vulkan 驱动（可设 GALCODE_TURNIP_ICD）";
  const kgsl = kgslDeviceOpenable();
  if (!kgsl) return `turnip: ICD 就绪 (${icd})，但 ${KGSL_NODE} 打不开 —— 容器没拿到 GPU 设备节点`;
  return `turnip: 就绪 (${icd})`;
}
