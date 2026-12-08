import fs from "node:fs/promises";
import path from "node:path";

const FAMILY_ALIASES = {
  idle: "idle", calm: "idle", neutral: "idle", 日常: "idle", 平静: "idle",
  smile: "smile", happy: "smile", joy: "smile", 开心: "smile", 微笑: "smile",
  kime: "kime", proud: "kime", confident: "kime", 得意: "kime",
  shy: "shy", embarrassed: "shy", 害羞: "shy", 羞涩: "shy",
  sad: "sad", 悲伤: "sad", 难过: "sad",
  cry: "cry", 哭泣: "cry",
  angry: "angry", anger: "angry", 生气: "angry", 愤怒: "angry",
  surprised: "surprised", surprise: "surprised", shock: "surprised", 惊讶: "surprised", 震惊: "surprised",
  serious: "serious", 认真: "serious", 严肃: "serious",
  thinking: "thinking", think: "thinking", confused: "thinking", 思考: "thinking", 迷茫: "thinking",
  question: "question", 疑问: "question",
  denial: "denial", deny: "denial", 否认: "denial", 摆手: "denial",
  nod: "nod", agree: "nod", 点头: "nod", 同意: "nod",
  check: "check", 确认: "check", 查看: "check",
  look: "look", 看向: "look", 回头: "look",
  bye: "bye", farewell: "bye", 道别: "bye",
  play: "play", perform: "play", 演奏: "play",
  action: "action", pose: "action", 亮相: "action",
  finish: "finish", 收尾: "finish", 落幕: "finish",
  join: "join", 合掌: "join",
  shadow: "shadow", 阴沉: "shadow",
  pale: "pale", 慌乱: "pale",
  bsmile: "bsmile"
};

function canonicalFamily(value) {
  const key = String(value || "").trim().toLowerCase();
  return FAMILY_ALIASES[key] || key;
}

// Cubism 2.1 的 `<角色>/.mtn_exp` 素材由三个工具产出，命名混着三套约定：
//   mtn_smile01_C / exp_shy01      (Cubism 3/4 chara 包原生名)
//   angry01 / nf_left01            (PARAM_IMPORT 直出的裸名, 朝向写成 _left/_right)
//   smile01_ingameV2_01 / smile01_e289  (同一个动作的变体尾缀)
// 三套都要落到「族 + 变体 + 朝向」，否则语义 acting 永远选不中。
const MOTION_TAIL_PATTERN = /_(ingamev\d*|e\d{2,}|b\d{4})$/i;
const DIRECTION_WORDS = { left: "R", right: "L", l: "L", r: "R", c: "C", center: "C" };

function nameParts(name, kind) {
  const bare = String(name || "").split("/").pop();
  const prefixed = bare.match(new RegExp(`^${kind === "motion" ? "mtn" : "exp"}_([a-z_]+?)(\\d+)?(?:_([LCR]))?$`, "i"));
  if (prefixed) {
    return {
      family: canonicalFamily(prefixed[1].replace(/_+$/, "")),
      variant: Number(prefixed[2] || 1),
      direction: String(prefixed[3] || "").toUpperCase()
    };
  }
  // 裸名从右往左剥壳。必须先剥变体尾缀（`_e289`、`_ingameV2`、`_b2024`）再剥数字，
  // 否则尾缀里的数字会被当成本体变体号，族名反而留下 `smile01_e` 这种残渣。
  let stem = bare;
  let variant = 0;
  for (let guard = 0; guard < 5; guard += 1) {
    const tail = stem.match(MOTION_TAIL_PATTERN);
    if (tail && tail.index > 0) {
      if (!variant) {
        const tailDigits = tail[1].match(/(\d+)$/);
        if (tailDigits) variant = Number(tailDigits[1]);
      }
      stem = stem.slice(0, tail.index).replace(/_+$/, "");
      continue;
    }
    const digits = stem.match(/(\d+)$/);
    if (digits && digits.index > 0) {
      if (!variant) variant = Number(digits[1]);
      stem = stem.slice(0, digits.index).replace(/_+$/, "");
      continue;
    }
    break;
  }
  let direction = "";
  const directionMatch = stem.match(/_(left|right|l|r|c|center)$/i);
  if (directionMatch) {
    direction = DIRECTION_WORDS[directionMatch[1].toLowerCase()] || "";
    stem = stem.slice(0, directionMatch.index);
  }
  const family = canonicalFamily(stem.replace(/_+$/, ""));
  if (!family) return { family: canonicalFamily(bare), variant: 1, direction: "" };
  return { family, variant: variant || 1, direction };
}

function regionsFor(parameters) {
  const regions = new Set();
  for (const id of parameters) {
    if (/Angle|Head|Neck/i.test(id)) regions.add("head");
    if (/Eye|Brow|Mouth|Tear|eyelid|Cheek|Blush|Face|Lip/i.test(id)) regions.add("face");
    if (/Body|Breath|Arm|Hand|Sleeve|Leg|Skirt|Mune|Hara|胴体|胸|袖/i.test(id)) regions.add("body");
    if (/Hair/i.test(id)) regions.add("hair");
  }
  return [...regions].sort();
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

function sharedReference(name, file) {
  return String(name || "").includes("/") || String(file || "").replaceAll("\\", "/").startsWith("..");
}

export async function inspectCharaDirecting(modelPath, modelJson) {
  const modelDir = path.dirname(modelPath);
  const references = modelJson?.FileReferences || {};
  // Cubism 2.1 的 model.json 没有 FileReferences，动作和表情直接挂在顶层：
  //   motions:     { "anon/angry01": [{ File: "../.mtn_exp/motions/PARAM_IMPORT__37/anon/angry01.mtn" }] }
  //   expressions: [ { name: "anon/angry01", file: "../.mtn_exp/expressions/__base__/anon/angry01.exp.json" } ]
  // 这些 `../` 引用是相对模型目录的正常相对路径，不是「共享库」，
  // 所以 Cubism 2 一律进原生列表，绝不能过 sharedReference（否则 motions 会再次全空）。
  const isCubism2 = !modelJson?.FileReferences && Boolean(modelJson?.motions || modelJson?.expressions);
  const motionSource = isCubism2 ? modelJson?.motions : references.Motions;
  const expressionSource = isCubism2 ? modelJson?.expressions : references.Expressions;
  const displayInfo = references.DisplayInfo
    ? await readJson(path.resolve(modelDir, references.DisplayInfo))
    : null;
  const modelParameters = new Set((displayInfo?.Parameters || []).map((entry) => entry.Id).filter(Boolean));

  async function readAction(file, kind) {
    const lower = String(file || "").toLowerCase();
    if (lower.endsWith(".mtn")) {
      const text = await fs.readFile(path.resolve(modelDir, file), "utf8").catch(() => "");
      const parameters = [...new Set((text.match(/^[A-Za-z0-9_]+\s*=/gm) || []).map((line) => line.split("=")[0].trim()))];
      const header = (key) => Number((text.match(new RegExp(`^\\$${key}\\s*=\\s*([\\d.]+)`, "m")) || [])[1] || 0);
      const fps = header("fps");
      let frames = 0;
      for (const line of text.split("\n")) {
        if (!/^[A-Za-z0-9_]+\s*=/.test(line)) continue;
        const values = line.slice(line.indexOf("=") + 1).split(",").length;
        if (values > frames) frames = values;
      }
      return {
        parameters,
        durationSec: fps && frames ? Number((frames / fps).toFixed(3)) : undefined,
        loop: true,
        fadeInSec: (header("fadein") || 0) / 1000 || undefined,
        fadeOutSec: (header("fadeout") || 0) / 1000 || undefined
      };
    }
    const json = await readJson(path.resolve(modelDir, file));
    const parameters = kind === "motion"
      ? (json?.Curves || []).filter((curve) => curve.Target === "Parameter").map((curve) => curve.Id).filter(Boolean)
      : [...(json?.Parameters || []).map((parameter) => parameter.Id), ...(json?.params || []).map((parameter) => parameter.id)].filter(Boolean);
    return {
      parameters,
      durationSec: Number(json?.Meta?.Duration || 0) || undefined,
      loop: kind === "motion" ? Boolean(json?.Meta?.Loop) : undefined,
      fadeInSec: Number(json?.Meta?.FadeInTime ?? json?.FadeInTime ?? json?.fade_in) / 1000 || undefined,
      fadeOutSec: Number(json?.Meta?.FadeOutTime ?? json?.FadeOutTime ?? json?.fade_out) / 1000 || undefined
    };
  }

  async function entry(name, file, kind) {
    const action = await readAction(file, kind);
    const uniqueParameters = [...new Set(action.parameters)];
    const supported = modelParameters.size
      ? uniqueParameters.filter((id) => modelParameters.has(id)).length
      : uniqueParameters.length;
    return {
      name,
      ...nameParts(name, kind),
      durationSec: action.durationSec,
      loop: action.loop,
      fadeInSec: action.fadeInSec,
      fadeOutSec: action.fadeOutSec,
      parameterCount: uniqueParameters.length,
      coverage: uniqueParameters.length ? supported / uniqueParameters.length : 1,
      regions: regionsFor(uniqueParameters)
    };
  }

  const motions = [];
  const expressions = [];
  const sharedMotions = [];
  const sharedExpressions = [];
  for (const [name, entries] of Object.entries(motionSource || {})) {
    const file = (Array.isArray(entries) ? entries[0]?.File || entries[0]?.file : "") || "";
    if (!file) continue;
    const target = isCubism2 ? motions : sharedReference(name, file) ? sharedMotions : motions;
    const item = await entry(name, file, "motion");
    // 运行时（PixiController.changeModelMotionByKey）把脚本里的字符串直接当 Cubism 的
    // motion group 名，而 Cubism 2 的 group 名形如 `anon/angry01`，所以输出必须是组名。
    item.group = name;
    item.native = target === motions;
    target.push(item);
    if (isCubism2 && name.includes("/")) {
      // 同时登记裸名，让作者和 AI 可以只写 `angry01`（清单里两种名字都给）。
      const bare = name.split("/").pop();
      if (bare && !target.some((existing) => existing.name === bare)) {
        target.push({ ...item, name: bare, ...nameParts(bare, "motion") });
      }
    }
  }
  for (const item of Array.isArray(expressionSource) ? expressionSource : []) {
    const name = item.Name || item.name;
    const file = item.File || item.file;
    if (!name || !file) continue;
    const target = isCubism2 ? expressions : sharedReference(name, file) ? sharedExpressions : expressions;
    const value = await entry(name, file, "expression");
    value.group = name;
    target.push(value);
    if (isCubism2 && name.includes("/")) {
      const bare = name.split("/").pop();
      if (bare && !target.some((existing) => existing.name === bare)) {
        target.push({ ...value, name: bare, ...nameParts(bare, "expression") });
      }
    }
  }
  return { motions, expressions, sharedMotions, sharedExpressions };
}

export function summarizeDirecting(asset) {
  const summarize = (entries, directional = false) => {
    const families = new Map();
    for (const entry of entries || []) {
      const current = families.get(entry.family) || { id: entry.family, variants: new Set(), directions: new Set(), regions: new Set() };
      current.variants.add(entry.variant);
      if (entry.direction) current.directions.add(entry.direction);
      for (const region of entry.regions || []) current.regions.add(region);
      families.set(entry.family, current);
    }
    return [...families.values()].map((entry) => ({
      id: entry.id,
      variants: [...entry.variants].sort((a, b) => a - b),
      ...(directional ? { directions: [...entry.directions].sort() } : {}),
      regions: [...entry.regions].sort()
    }));
  };
  return {
    motionFamilies: summarize(asset.directing?.motions, true),
    expressionFamilies: summarize(asset.directing?.expressions),
    sharedMotionFamilies: [...new Set((asset.directing?.sharedMotions || []).map((entry) => entry.family))].sort(),
    sharedExpressionFamilies: [...new Set((asset.directing?.sharedExpressions || []).map((entry) => entry.family))].sort()
  };
}

function intensityValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.min(1, value));
  if (value === "high" || value === "strong") return 1;
  if (value === "medium") return 0.5;
  return 0;
}

function directionValue(value) {
  const key = String(value || "audience").toLowerCase();
  if (["c", "center", "audience", "camera", "观众", "镜头"].includes(key)) return "C";
  if (["l", "right", "screen-right", "右", "右侧"].includes(key)) return "L";
  if (["r", "left", "screen-left", "左", "左侧"].includes(key)) return "R";
  return "C";
}

function exactEntry(entries, name) {
  const list = entries || [];
  return list.find((entry) => entry.name === name) || list.find((entry) => entry.group === name) || null;
}

// 运行时只认 group 名（Cubism 2 的 `anon/angry01`、Cubism 3/4 的原生名），
// 裸名只是作者写法，落进脚本前必须换回 group。
function outputName(entry) {
  return entry?.group || entry?.name || "";
}

function validateExact(entry, name, field, asset) {
  if (!entry) {
    const error = new Error(`${field} '${name}' is not registered on Live2D asset ${asset.id}.`);
    error.code = "LIVE2D_ACTION_NOT_FOUND";
    throw error;
  }
  if (entry.coverage < 0.5) {
    const error = new Error(`${field} '${name}' covers only ${Math.round(entry.coverage * 100)}% of driven parameters on ${asset.id}; choose a native or more compatible action.`);
    error.code = "LIVE2D_ACTION_INCOMPATIBLE";
    throw error;
  }
  return entry;
}

function chooseEntry(entries, family, { directional, gaze, intensity, shared }) {
  const direction = directionValue(gaze);
  const wanted = intensityValue(intensity);
  const candidates = (entries || []).filter((entry) => {
    if (entry.family !== family || entry.coverage < 0.75) return false;
    if (directional && entry.direction && entry.direction !== direction) return false;
    // Cubism 2 的原生名本身就含 `/`（`anon/angry01`），所以不能再靠名字里有没有斜杠
    // 判断「是不是共享库」，改看这条目登记时落在原生列表还是共享列表。
    return shared || entry.native !== false;
  });
  const variants = candidates.map((entry) => entry.variant);
  const minVariant = Math.min(...variants);
  const maxVariant = Math.max(...variants);
  const targetVariant = minVariant + wanted * (maxVariant - minVariant);
  const ranked = [...candidates].sort((a, b) => {
    const nativeScore = Number(b.native !== false) - Number(a.native !== false);
    if (nativeScore) return nativeScore;
    const directionScore = Number(Boolean(b.direction)) - Number(Boolean(a.direction));
    if (directionScore) return directionScore;
    const intensityScore = Math.abs(a.variant - targetVariant) - Math.abs(b.variant - targetVariant);
    if (intensityScore) return intensityScore;
    return b.coverage - a.coverage || a.name.localeCompare(b.name);
  });
  return ranked[0] || null;
}

export function resolveLive2DFigure(action, asset) {
  if (asset?.pack !== "chara") return { motion: action.motion || "", expression: action.expression || "" };
  const acting = action.acting && typeof action.acting === "object" ? action.acting : null;
  const directing = asset.directing;
  if (!directing) return { motion: action.motion || "", expression: action.expression || "" };
  const allMotions = [...(directing.motions || []), ...(directing.sharedMotions || [])];
  const allExpressions = [...(directing.expressions || []), ...(directing.sharedExpressions || [])];
  const shared = Boolean(acting?.allowShared);
  const motionFamily = canonicalFamily(acting?.gesture || acting?.motion || acting?.emotion || "idle");
  const expressionFamily = canonicalFamily(acting?.expression || acting?.emotion || "idle");

  let motion;
  if (action.motion) {
    const native = exactEntry(directing.motions, action.motion);
    const donor = exactEntry(directing.sharedMotions, action.motion);
    motion = outputName(validateExact(native || donor, action.motion, "motion", asset));
  } else if (acting) {
    const entry = chooseEntry(allMotions, motionFamily, { directional: true, gaze: acting.gaze, intensity: acting.intensity, shared });
    if (!entry) {
      const available = [...new Set((directing.motions || []).filter((item) => item.native !== false).map((item) => item.family))].sort();
      const error = new Error(`acting motion '${motionFamily}' is unavailable on ${asset.id}; native families: ${available.join(", ")}`);
      error.code = "LIVE2D_ACTING_NOT_FOUND";
      throw error;
    }
    motion = outputName(entry);
  }

  let expression;
  if (action.expression) {
    const native = exactEntry(directing.expressions, action.expression);
    const donor = exactEntry(directing.sharedExpressions, action.expression);
    expression = outputName(validateExact(native || donor, action.expression, "expression", asset));
  } else if (acting) {
    const entry = chooseEntry(allExpressions, expressionFamily, { directional: false, intensity: acting.intensity, shared });
    if (!entry) {
      const available = [...new Set((directing.expressions || []).filter((item) => item.native !== false).map((item) => item.family))].sort();
      const error = new Error(`acting expression '${expressionFamily}' is unavailable on ${asset.id}; native families: ${available.join(", ")}`);
      error.code = "LIVE2D_ACTING_NOT_FOUND";
      throw error;
    }
    expression = outputName(entry);
  }
  return { motion: motion || "", expression: expression || "" };
}
