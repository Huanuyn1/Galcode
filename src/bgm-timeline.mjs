// BGM schedule: the single authoritative list of "what the engine actually
// plays, and when". The compiler emits a WebGAL `bgm:` / `bgm:none` command AND
// records the matching event here in the same breath, so the post-mix
// soundtrack cannot drift from what the preview plays.
//
// The finished entries use the existing story.bgm[] contract
// (assetName / assetPath / startSec / endSec / volume / fadeIn / fadeOut) plus
// one new field: offsetSec = where inside the source file to start reading.
// Keeping the source offset separate from the timeline position is what makes
// `atrim` (source) and `adelay` (placement) independent in mix-bgm.mjs.

export const DEFAULT_BGM_VOLUME = 0.55;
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
    volume: normalizeVolume(volume),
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

// WebGAL takes -volume in 0..100; the story.bgm contract uses 0..1.
export function normalizeVolume(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return DEFAULT_BGM_VOLUME;
  return Math.max(0, Math.min(raw > 1 ? raw / 100 : raw, 1));
}

// Fold play/stop events into absolute windows on the finished video. A play
// while something is already playing REPLACES it (that is what WebGAL's
// playBgm does), so the previous window closes at the new track's start. A
// file that is stopped and later started again yields two separate entries —
// events are never deduplicated by file name.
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
    // No crossfade: WebGAL swaps the source outright, so the outgoing track
    // ends exactly where the incoming one begins.
    close(event.atSec, 0);
    current = {
      assetName: event.assetName,
      assetPath: event.assetPath || "",
      startSec: event.atSec,
      endSec: end,
      offsetSec: event.offsetSec || 0,
      volume: normalizeVolume(event.volume),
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

// Keep legacy top-level story.bgm[] support, but never mix the same thing
// twice: a legacy entry that covers the same file over the same stretch of the
// finished video as a compiler-derived event is dropped.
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
