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

// 把播放、停播事件整理成成片时间轴上的区间。新的播放事件结束上一段；
// 同一文件停止后再播会生成两个独立区间，不按文件名去重。
export function finalizeBgmSchedule(schedule, { totalSec, fadeOut = DEFAULT_BGM_FADE_OUT } = {}) {
  const end = Math.max(0, Number(totalSec) || 0);
  const events = [...(schedule?.events || [])].sort((a, b) => a.atSec - b.atSec);
  const entries = [];
  let current = null;

  const close = (atSec, tailFadeOut) => {
    if (!current) return;
    current.endSec = Math.max(current.startSec, Math.min(atSec, end));
    if (tailFadeOut != null) current.fadeOut = Math.max(0, Number(tailFadeOut) || 0);
    entries.push(current);
    current = null;
  };

  for (const event of events) {
    if (event.kind === "stop") {
      close(event.atSec, event.fadeOut);
      continue;
    }
    // 切换曲目不交叉淡化：上一段在下一段开始时结束。
    close(event.atSec, 0);
    current = {
      assetName: event.assetName,
      assetPath: event.assetPath || "",
      startSec: event.atSec,
      endSec: end,
      offsetSec: event.offsetSec || 0,
      volume: event.volume,
      fadeIn: event.fadeIn,
      fadeOut
    };
  }
  close(end, fadeOut);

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
