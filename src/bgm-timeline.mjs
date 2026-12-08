// BGM 时间表：编译器生成 WebGAL 的 `bgm:` / `bgm:none` 指令时，也同时记录对应事件。
// 录制后按这份时间表混音。沿用 story.bgm[] 的字段，另加 offsetSec 表示从源文件第几秒开始读。
// 在 mix-bgm.mjs 中，`atrim` 裁剪源文件，`adelay` 决定在成片第几秒入场。

export const DEFAULT_BGM_VOLUME_PERCENT = 55;
export const DEFAULT_BGM_FADE_IN = 1.8;
export const DEFAULT_BGM_FADE_OUT = 2;

export function createBgmSchedule() {
  return { events: [] };
}

export function recordBgmPlay(schedule, { assetName, assetPath, atSec, volume, fadeIn, offsetSec }) {
  if (!assetName) return null;
  const event = {
    kind: "play",
    assetName: String(assetName),
    assetPath: assetPath || "",
    atSec: Math.max(0, Number(atSec) || 0),
    volume: bgmVolumePercent(volume) / 100,
    fadeIn: Math.max(0, Number(fadeIn ?? DEFAULT_BGM_FADE_IN) || 0),
    offsetSec: Math.max(0, Number(offsetSec) || 0)
  };
  schedule.events.push(event);
  return event;
}

export function recordBgmStop(schedule, { atSec, fadeOut } = {}) {
  const event = {
    kind: "stop",
    atSec: Math.max(0, Number(atSec) || 0),
    fadeOut: Math.max(0, Number(fadeOut ?? DEFAULT_BGM_FADE_OUT) || 0)
  };
  schedule.events.push(event);
  return event;
}

// WebGAL 的 -volume 是 0～100 的百分比，story.bgm 的音量则是 0～1。
export function bgmVolumePercent(value) {
  if (value == null || String(value).trim() === "") return DEFAULT_BGM_VOLUME_PERCENT;
  const raw = Number(value);
  if (!Number.isFinite(raw)) return DEFAULT_BGM_VOLUME_PERCENT;
  return Math.max(0, Math.min(raw, 100));
}

// 把播放、停播事件整理成成片时间轴上的区间。收尾规则与 WebGAL 对齐：
//   - `bgm:none -enter=N`：从指令那一刻起再淡出 N 秒才真正无声，区间必须覆盖这段尾巴；
//   - 被新曲目顶掉：在切换点硬切，不留尾巴；
//   - 一直没停：播到成片结尾，并按默认时长淡出。
// endSec 因此是「真正无声的时刻」，mix-bgm.mjs 把淡出放在窗口最后 fadeOut 秒，
// 起点正好落在停播指令上。同一文件停止后再播会生成两个独立区间，不按文件名去重。
export function finalizeBgmSchedule(schedule, { totalSec, fadeOut = DEFAULT_BGM_FADE_OUT } = {}) {
  const end = Math.max(0, Number(totalSec) || 0);
  const events = [...(schedule?.events || [])].sort((a, b) => a.atSec - b.atSec);
  const entries = [];
  let current = null;

  const close = (cutAtSec = null) => {
    if (!current) return;
    const startSec = current.startSec;
    let audibleEnd;
    let tail;
    if (current.stopAt == null) {
      // 还没收到停播指令：要么被新曲目硬切，要么一直播到成片结尾。
      audibleEnd = cutAtSec == null ? end : cutAtSec;
      tail = cutAtSec == null ? fadeOut : 0;
    } else {
      // 停播指令之后继续淡出；被新曲目提前顶掉时，尾巴在切换点截断。
      audibleEnd = current.stopAt + current.stopFadeOut;
      tail = current.stopFadeOut;
      if (cutAtSec != null && cutAtSec < audibleEnd) {
        audibleEnd = cutAtSec;
        tail = Math.max(0, cutAtSec - current.stopAt);
      }
    }
    audibleEnd = Math.min(audibleEnd, end);
    if (current.stopAt != null) {
      // 淡出从停播点开始；成片放不下整段尾巴时按可用长度收缩。
      tail = Math.max(0, audibleEnd - current.stopAt);
    } else {
      tail = Math.min(tail, Math.max(0, audibleEnd - startSec));
    }
    entries.push({
      assetName: current.assetName,
      assetPath: current.assetPath,
      startSec,
      endSec: Math.max(startSec, audibleEnd),
      offsetSec: current.offsetSec,
      volume: current.volume,
      fadeIn: current.fadeIn,
      fadeOut: Math.max(0, tail)
    });
    current = null;
  };

  for (const event of events) {
    if (event.kind === "stop") {
      // 重复的停播指令不改动已经开始的淡出。
      if (current && current.stopAt == null) {
        current.stopAt = event.atSec;
        current.stopFadeOut = Math.max(0, Number(event.fadeOut) || 0);
      }
      continue;
    }
    // 切换曲目不交叉淡化：上一段在下一段开始时结束。
    close(event.atSec);
    current = {
      assetName: event.assetName,
      assetPath: event.assetPath || "",
      startSec: event.atSec,
      offsetSec: event.offsetSec || 0,
      volume: event.volume,
      fadeIn: event.fadeIn,
      stopAt: null,
      stopFadeOut: 0
    };
  }
  close();

  return entries.filter((entry) => entry.endSec - entry.startSec > 0.001);
}

function sourceKey(entry) {
  const raw = entry?.assetName || entry?.assetPath || entry?.src || "";
  return String(raw).split(/[\\/]/).pop().toLowerCase();
}

// 保留旧的顶层 story.bgm[]，但避免重复混音：同一文件的旧条目若与编译生成的条目在时间上重合，就按下方规则去重。
export function mergeBgmEntries(derived, legacy, { overlapToleranceSec = 0.5 } = {}) {
  const kept = [];
  for (const entry of Array.isArray(legacy) ? legacy : []) {
    const key = sourceKey(entry);
    if (!key) continue;
    const duplicated = derived.some((event) => {
      if (sourceKey(event) !== key) return false;
      const start = Number(entry.startSec || 0);
      const end = Number(entry.endSec ?? start);
      const overlap = Math.min(end, event.endSec) - Math.max(start, event.startSec);
      return overlap > overlapToleranceSec;
    });
    if (!duplicated) kept.push(entry);
  }
  return [...derived, ...kept];
}
