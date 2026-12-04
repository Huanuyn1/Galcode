import fs from "node:fs/promises";
import fssync from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { killChildTree } from "../proc.mjs";
import { recorderBrowserStatus, resolveRecorderBrowserUrl } from "../recorder/browser.mjs";
import { probeCubismCoreGeneration } from "../live2d-compat.mjs";
import { resolveLive2DFigure, summarizeDirecting } from "../live2d-directing.mjs";
import { buildStoryTiming } from "../story-timing.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GALCODE_BIN = path.join(ROOT_DIR, "bin", "galcode.js");
// GALCODE_MCP_DIR overrides the state directory (used by tests to stay hermetic).
const MCP_DIR = process.env.GALCODE_MCP_DIR
  ? path.resolve(process.env.GALCODE_MCP_DIR)
  : path.join(ROOT_DIR, ".galcode", "mcp");
const JOB_DIR = path.join(MCP_DIR, "jobs");
const STORY_DIR = path.join(MCP_DIR, "stories");
const DEFAULT_MANIFEST = path.join(MCP_DIR, "asset-manifest.json");
const SERVER_NAME = "galcode-mcp";
const SERVER_VERSION = "0.1.0";
const PROTOCOL_VERSION = "2024-11-05";

const CHARACTER_CATALOG = [
  {
    key: "tomori",
    displayName: "高松灯",
    aliases: ["高松灯", "灯", "Tomori"],
    writingNotes: "Soft-spoken, intensely sincere, drawn to words and small emotional signals. Best used for quiet pressure, fragile courage, and confessions that arrive slowly.",
    profile: {
      voice: "短句、停顿和具体物象比流畅陈词更重要；她用捡拾、歌词和笨拙比喻逼近感受。",
      want: "想被接纳，也想把无法直接说出口的心意真正传达给别人。",
      defense: "退缩、沉默、把责任揽到自己身上；鼓足勇气时才突然说得极直。",
      relationships: "爱音的主动能让她敢迈出一步；立希的保护既让她安心也可能替她说过头。",
      avoid: "不要写成只会哭泣的沉默道具，也不要让她突然变成能言善辩的气氛担当。"
    }
  },
  {
    key: "anon",
    displayName: "千早爱音",
    aliases: ["千早爱音", "爱音", "Anon"],
    writingNotes: "Social, restless, prideful but not shallow. Useful for scenes where a bright tone hides insecurity, apology, or the need to keep moving.",
    profile: {
      voice: "语速快、会自嘲和撑场面，越在意越容易用轻松话题包装真实需求。",
      want: "想被看见、被需要，并证明自己不是只能随波逐流的人。",
      defense: "虚荣、逃避和故作轻松背后是不安；真正的成长发生在她承认受伤后仍愿意留下。",
      relationships: "她对灯的直率既心疼又着急；与立希互呛不代表没有信任；会察觉素世客套里的距离。",
      avoid: "不要简化成社牛、爱慕虚荣或无休止撒娇，她的明亮必须有敏感和自尊作支撑。"
    }
  },
  {
    key: "soyo",
    displayName: "长崎爽世",
    aliases: ["长崎爽世", "爽世", "Soyo"],
    writingNotes: "Polite and composed on the surface, careful with distance and control. Works well for subtext, elegant avoidance, and conversations with a sting.",
    profile: {
      voice: "礼貌、完整、留有余地；真正的刺藏在措辞过度得体和突然不再解释的瞬间。",
      want: "渴望稳定且不会被抛下的归属，也在学习接受关系无法靠维系旧形状来保存。",
      defense: "控制距离、照顾所有人、用过去替代当下；被戳穿时先冷下来而非立刻坦白。",
      relationships: "与爱音的熟稔常带试探；对立希的直接会有摩擦；旧乐队记忆影响她的判断但不是全部人格。",
      avoid: "不要写成天生腹黑的反派，也不要用一次道歉抹平她的戒备和复杂。"
    }
  },
  {
    key: "taki",
    displayName: "椎名立希",
    aliases: ["椎名立希", "立希", "Taki"],
    writingNotes: "Blunt, disciplined, protective, easily irritated when things drift. Strong for rhythm, confrontation, and practical emotional care.",
    profile: {
      voice: "直接、短促、先谈问题和行动；不擅长把关心包装成好听的话。",
      want: "想把音乐和责任做好，并保护那些她承认自己真正在意的人。",
      defense: "用严厉和不耐烦掩盖笨拙与自我要求，受伤时更容易先推开别人。",
      relationships: "对灯的保护欲强但也需要学习尊重其主体性；与爱音互呛是磨合方式；对乐队并非只有义务。",
      avoid: "不要把她写成持续发怒的压场工具，严厉之后要能看见责任和关心。"
    }
  },
  {
    key: "rana",
    displayName: "要乐奈",
    aliases: ["要乐奈", "乐奈", "Rana"],
    writingNotes: "Instinctive, concise, independent. Best used as a strange clear note in a scene, changing the emotional weather with one simple line.",
    profile: {
      voice: "极简、凭直觉行动，常用具体需要或一句看似离题的话切中局势。",
      want: "寻找有趣、自在且能继续弹吉他的地方。",
      defense: "不被常规社交脚本束缚，但不等于没有观察力或情感。",
      relationships: "她可以被别人的执念吸引，却不会替任何人承担说教或调解任务。",
      avoid: "不要只写猫、抹茶芭菲和随机出没；每次插话都应改变节奏或暴露真相。"
    }
  },
  {
    key: "sakiko",
    displayName: "丰川祥子",
    aliases: ["丰川祥子", "祥子", "Sakiko"],
    writingNotes: "Formal, theatrical, burdened by pride and obligation. Useful for high-tension restraint, grandeur, and carefully chosen cracks.",
    profile: {
      voice: "正式、克制、带舞台感；越脆弱越可能把话说得决绝和完整。",
      want: "想守住选择、尊严和亲手建立的世界，同时难以承认自己也渴望被理解。",
      defense: "用责任、身份和冷硬边界遮住无力感；破防往往藏在极短的迟疑而非长篇自白。",
      relationships: "与旧友的距离同时包含亏欠、保护和自尊；与合作者可以真诚投入但不容许失去掌控。",
      avoid: "不要写成单纯冷酷的掌权者，也不要轻易用他人一句安慰解决她的处境。"
    }
  },
  {
    key: "mutsumi",
    displayName: "若叶睦",
    aliases: ["若叶睦", "睦", "Mutsumi"],
    writingNotes: "Quiet, literal, difficult to read, often emotionally decisive in understated ways. Good for pauses, simple truths, and uneasy loyalty.",
    profile: {
      voice: "简短、字面、反应不循常规；重要决定常常只由一个小动作或一句话显现。",
      want: "想让自己的感受和选择被看见，而不是一直作为别人期待的容器。",
      defense: "沉默和顺从可能同时是自我保护与挣扎，不应被解释成绝对空白。",
      relationships: "她会忠诚，也可能在关键时刻作出出人意料的独立选择；不要替她把动机说满。",
      avoid: "不要写成没有情绪的木偶或纯粹谜语人，保留具体、可感知的心理重量。"
    }
  },
  {
    key: "uika",
    displayName: "三角初华",
    aliases: ["三角初华", "初华", "Uika"],
    writingNotes: "Gentle, public-facing, skilled at smoothing the room while carrying private tension. Fits mediator roles and warm but conflicted scenes.",
    profile: {
      voice: "温和、体贴、善于接住别人的话，真正在意时反而更谨慎。",
      want: "想维持关系与共同舞台，也想确认自己的位置不是只靠体贴换来。",
      defense: "先平滑冲突、把私人压力藏起来，偶尔才露出执着和不安。",
      relationships: "她能理解不同立场，却不应自动成为无私调解者；亲密关系中的期待需要被正面处理。",
      avoid: "不要写成永远正确的温柔圣人，也不要让执着毫无铺垫地变成控制欲。"
    }
  },
  {
    key: "umiri",
    displayName: "八幡海铃",
    aliases: ["八幡海铃", "海铃", "海玲", "Umiri"],
    writingNotes: "Cool, observant, professional, often direct without being loud. Useful for grounding a dramatic scene with sharp clarity.",
    profile: {
      voice: "冷静、精准、少说废话，常用事实和可执行的下一步表达立场。",
      want: "想找到值得投入并能相互信任的关系，而不只是完成专业任务。",
      defense: "用职业距离保护自己，先观察再投入；在乎时不一定提高音量。",
      relationships: "她能给锋利建议也能尊重边界，与他人建立信任需要具体共同经历。",
      avoid: "不要写成全知全能或无感情的吐槽机器，冷静之下要有选择和偏向。"
    }
  },
  {
    key: "nyamu",
    displayName: "祐天寺若麦",
    aliases: ["祐天寺若麦", "若麦", "喵梦", "Nyamu"],
    writingNotes: "Playful, performative, internet-aware, but not only comic relief. Good for breaking tension or making hidden motives visible.",
    profile: {
      voice: "轻快、外向、懂镜头和流量语言，常用玩笑试探别人的底线。",
      want: "想获得认可并让野心得到回报，不愿自己的努力被当成轻浮。",
      defense: "把真实渴望藏在表演和调侃里，局势不利时先掌握叙事权。",
      relationships: "她会挑衅权威也会观察同伴反应；搞笑和算计之外要保留对舞台与认可的认真。",
      avoid: "不要只写成吵闹网红或纯粹利己者，她的大胆必须伴随真实代价。"
    }
  },
  {
    key: "mahoro",
    displayName: "滨崎茉幌",
    aliases: ["滨崎茉幌", "茉幌", "Mahoro"],
    writingNotes: "millsage member (chara pack B group). Canon footing is thin in this repo — use her to widen the cast beyond MyGO/Mujica and define her voice together with the user before giving her a lead role."
  },
  {
    key: "houka",
    displayName: "和泉朋花",
    aliases: ["和泉朋花", "朋花", "Houka"],
    writingNotes: "millsage member (chara pack B group). Canon footing is thin in this repo — use her to widen the cast beyond MyGO/Mujica and define her voice together with the user before giving her a lead role."
  },
  {
    key: "hotaru",
    displayName: "汐见萤",
    aliases: ["汐见萤", "萤", "Hotaru"],
    writingNotes: "millsage member (chara pack B group). Canon footing is thin in this repo — use her to widen the cast beyond MyGO/Mujica and define her voice together with the user before giving her a lead role."
  },
  {
    key: "natsume",
    displayName: "伊泽枣",
    aliases: ["伊泽枣", "枣", "Natsume"],
    writingNotes: "millsage member (chara pack B group). Canon footing is thin in this repo — use her to widen the cast beyond MyGO/Mujica and define her voice together with the user before giving her a lead role."
  },
  {
    key: "nagi",
    displayName: "琴平凪",
    aliases: ["琴平凪", "凪", "Nagi"],
    writingNotes: "millsage member (chara pack B group). Canon footing is thin in this repo — use her to widen the cast beyond MyGO/Mujica and define her voice together with the user before giving her a lead role."
  },
  {
    key: "arale",
    displayName: "仲町阿拉蕾",
    aliases: ["仲町阿拉蕾", "阿拉蕾", "Arale"],
    writingNotes: "MewType member (chara pack C group); the band skews lighter and more online-native than MyGO. Good for comic beats, meta-flavored scenes, or an outsider who says the quiet thing casually."
  },
  {
    key: "miyako",
    displayName: "藤都子",
    aliases: ["藤都子", "都子", "Miyako"],
    writingNotes: "MewType member (chara pack C group); the band skews lighter and more online-native than MyGO. Good for comic beats, meta-flavored scenes, or an outsider who says the quiet thing casually."
  },
  {
    key: "ritsu",
    displayName: "峰月律",
    aliases: ["峰月律", "律", "Ritsu"],
    writingNotes: "MewType member (chara pack C group); the band skews lighter and more online-native than MyGO. Good for comic beats, meta-flavored scenes, or an outsider who says the quiet thing casually."
  },
  {
    key: "nonoka",
    displayName: "宫永野乃花",
    aliases: ["宫永野乃花", "野乃花", "Nonoka"],
    writingNotes: "MewType member (chara pack C group); the band skews lighter and more online-native than MyGO. Good for comic beats, meta-flavored scenes, or an outsider who says the quiet thing casually."
  },
  {
    key: "yuno",
    displayName: "千石由乃",
    aliases: ["千石由乃", "由乃", "Yuno"],
    writingNotes: "MewType member (chara pack C group); the band skews lighter and more online-native than MyGO. Good for comic beats, meta-flavored scenes, or an outsider who says the quiet thing casually."
  },
  {
    key: "raika",
    displayName: "须贺蕾叶",
    aliases: ["须贺蕾叶", "蕾叶", "Raika"],
    writingNotes: "Dumb Rock! member (chara pack D group); the band carries loud, theatrical rock energy. Use for high-contrast scenes, stage bravado, or pressure that arrives head-on instead of sideways."
  },
  {
    key: "yomogi",
    displayName: "矢仓蓬咲",
    aliases: ["矢仓蓬咲", "臬咲", "蓬咲", "Yomogi"],
    writingNotes: "Dumb Rock! member (chara pack D group); the band carries loud, theatrical rock energy. Use for high-contrast scenes, stage bravado, or pressure that arrives head-on instead of sideways."
  },
  {
    key: "shizuku",
    displayName: "四宫宁月",
    aliases: ["四宫宁月", "宁月", "Shizuku"],
    writingNotes: "Dumb Rock! member (chara pack D group); the band carries loud, theatrical rock energy. Use for high-contrast scenes, stage bravado, or pressure that arrives head-on instead of sideways."
  },
  {
    key: "chieri",
    displayName: "梅里千樱梨",
    aliases: ["梅里千樱梨", "千樱梨", "Chieri"],
    writingNotes: "Dumb Rock! member (chara pack D group); the band carries loud, theatrical rock energy. Use for high-contrast scenes, stage bravado, or pressure that arrives head-on instead of sideways."
  },
  {
    key: "miku",
    displayName: "马桥心玖",
    aliases: ["马桥心玖", "心玖", "Miku"],
    writingNotes: "Dumb Rock! member (chara pack D group); the band carries loud, theatrical rock energy. Use for high-contrast scenes, stage bravado, or pressure that arrives head-on instead of sideways."
  }
];

// chara 包(figure/chara/,Cubism 3/4)的跨角色注册名前缀:
// 00_ = 模型自己;A01-A10 = MyGO/Ave Mujica;B01-B05 = millsage;
// C01-C05 = 梦限大 MewType;D01-D05 = 一家 Dumb Rock!。前缀必须完整。
const CHARA_SHARED_NAME_PATTERN = /^(00|[ABCD]\d{2})_[^/]+\/.+/;

const STORY_SCHEMA = {
  title: "string",
  description: "string",
  durationSec: "number, creative target only; compiled timeline is authoritative",
  characters: ["string"],
  direction: {
    premise: "optional but recommended: concrete situation and dramatic question",
    characterArcs: [{ character: "name", want: "external goal", need: "internal need", defense: "coping pattern", change: "visible change by the ending" }]
  },
  scenes: [
    {
      id: "string",
      title: "string",
      direction: {
        pov: "whose experience anchors the scene",
        goal: "what the POV character tries to achieve",
        obstacle: "what makes the goal difficult",
        turn: "new information, decision or emotional reversal",
        exitState: "relationship/emotional state carried into the next scene"
      },
      backgroundAssetId: "asset id from galcode://assets, optional",
      bgmAssetId: "asset id from galcode://assets, optional",
      actions: [
        {
          type: "figure",
          character: "string, or 'none' to clear a position",
          assetId: "asset id from manifest, required unless character is none",
          position: "left|center|right",
          acting: {
            gesture: "optional semantic body action such as denial, nod, look, smile",
            emotion: "optional semantic fallback for motion and expression",
            expression: "optional independent facial emotion such as shy, sad, smile",
            gaze: "audience|left|right; _L faces screen-right and _R faces screen-left",
            intensity: "low|medium|high or 0..1",
            allowShared: "optional boolean; cross-character actions require explicit opt-in and >=75% parameter coverage"
          },
          motion: "exact Live2D motion ID; overrides acting.gesture. Required only when no acting is supplied",
          expression: "exact Live2D expression ID; overrides acting.expression. Required only when no acting is supplied",
          transform: "optional framing override for Live2D figures: { x, y, scale } (stage px from center; default bust shot is scale 1.9, y 505, x ∓200 by position)"
        },
        { type: "line", speaker: "string", text: "string", subtext: "optional hidden intention or emotional beat", durationSec: "number; omit for deterministic reading-time estimate" },
        { type: "narration", text: "string", subtext: "optional narrative purpose", durationSec: "number; omit for deterministic reading-time estimate" },
        { type: "wait", durationSec: "number" }
      ]
    }
  ],
  bgm: [
    { assetName: "file name from bgm assets", startSec: 0, endSec: 60, volume: 0.25, fadeIn: 2, fadeOut: 3 }
  ],
  video: {
    title: "string",
    description: "string",
    tags: ["string"]
  }
};

const WEBGAL_RULES = [
  "Galcode compiles structured story JSON into WebGAL scripts.",
  "A scene should set backgroundAssetId and optional bgmAssetId before dialogue starts.",
  "There are three figure positions: left, center, right. One position can hold only one character.",
  "To replace a character in a position, first send a figure action with character='none' for that position.",
  "For Live2D figure actions, use an assetId from galcode://assets and choose motion/expression from that asset.",
  "chara pack assets (pack='chara') also accept cross-character names like A05_素世/exp_smile01 (prefix_角色/名); the prefix is mandatory and the model path always stays the acting character's own model.",
  "Do not use the same character in multiple positions at the same time.",
  "Use motion changes every few lines. A whole scene using only idle01 will look like a slide deck.",
  "Use line actions for spoken dialogue, narration actions for narration, and wait actions for dramatic pauses.",
  "Avoid copyrighted lyrics and keep generated content suitable for non-commercial fan experimentation."
].join("\n");

const STYLE_GUIDE = [
  "Galcode is best used as a rendering toolchain, not as the story agent.",
  "Let the host AI discuss ideas with the user, then write a complete story JSON.",
  "Prefer compact scenes with clear emotional turns: setup, pressure, reveal, aftertaste.",
  "MyGO-like stories often benefit from awkward honesty, rain-after-sun relief, and unresolved but forward-moving endings.",
  "Ave Mujica-like stories can lean theatrical, restrained, and sharp, but avoid flattening characters into one-note drama.",
  "The public repository does not bundle official Live2D SDK/runtime or official model assets. If assets are missing, write stories that can still compile, then tell the user which files must be supplied for full Live2D output."
].join("\n");

const WORKFLOW_GUARDRAILS = [
  "Operational rules — read before running any preview/record job:",
  "1. NEVER edit engine, vendor/, or src/ files. If the toolchain misbehaves, report the exact error to the user and stop. Do not patch, do not work around silently.",
  "2. Before any long recording, validate the pipeline with a short one first (galcode_render_video with duration=10~15). Only record the full story after the short one looks right.",
  "3. Use a fresh output name (final-v2.mp4, …) if the user has not asked to overwrite the previous video.",
  "4. galcode_render_video: leave mode unset (deterministic is the default and the only smooth one). Do not pass mode=realtime unless the user explicitly asks for a quick rough preview. If a deterministic run dies with 'Target closed', the recorder retries sandboxless on its own — never switch to realtime because of that error.",
  "5. Browser download/probe failures self-heal (integrity re-download, sandboxless fallback). If it still fails after that, report; never hand-tune launch flags or loop retries.",
  "6. Do not declare a platform/API 'removed' or 'unsupported' from one local failure. Check the runtime-status resource or ask the user.",
  "7. When something looks wrong in a recording, extract a frame and look at it before theorizing (ffmpeg -ss <t> -i final.mp4 -frames:v 1 out.png)."
].join("\n");

const EXAMPLE_STORY = {
  title: "雨后还要继续",
  description: "A short non-commercial fan scene about saying one true thing after avoiding many.",
  durationSec: 60,
  characters: ["高松灯", "千早爱音"],
  scenes: [
    {
      id: "rain-after",
      title: "雨后的屋顶",
      backgroundAssetId: "",
      bgmAssetId: "",
      actions: [
        { type: "narration", text: "雨停以后，地面把天空还给了她们。", durationSec: 4 },
        { type: "line", speaker: "千早爱音", text: "我刚刚说得太轻松了。", durationSec: 5 },
        { type: "line", speaker: "高松灯", text: "可是你没有走掉。", durationSec: 5 },
        { type: "wait", durationSec: 2 },
        { type: "line", speaker: "千早爱音", text: "那就再迷路一次吧。这次我会问路。", durationSec: 6 }
      ]
    }
  ],
  video: {
    title: "雨后还要继续",
    description: "Generated with Galcode.",
    tags: ["Galcode", "WebGAL"]
  }
};

const RESOURCE_DEFS = [
  { uri: "galcode://characters", name: "Galcode characters", mimeType: "application/json", description: "Character keys, aliases, and lightweight writing notes." },
  { uri: "galcode://assets", name: "Galcode asset summary", mimeType: "application/json", description: "Available asset ids and metadata; does not include copyrighted file contents." },
  { uri: "galcode://story-schema", name: "Galcode story schema", mimeType: "application/json", description: "Structured story JSON shape expected by galcode_compile_story." },
  { uri: "galcode://webgal-rules", name: "Galcode WebGAL rules", mimeType: "text/plain", description: "Rules for positions, figure actions, dialogue, and engine-compatible scripts." },
  { uri: "galcode://workflow-guardrails", name: "Galcode workflow guardrails", mimeType: "text/plain", description: "Operational safety rules for preview/record jobs (no source edits, short-test-first, never overwrite deliverables)." },
  { uri: "galcode://style-guide", name: "Galcode style guide", mimeType: "text/plain", description: "Creative guidance for the host AI while iterating a story with the user." },
  { uri: "galcode://examples", name: "Galcode examples", mimeType: "application/json", description: "Small story JSON examples for the host model." },
  { uri: "galcode://runtime-status", name: "Galcode runtime status", mimeType: "application/json", description: "Local dependency and runtime availability summary." }
];

const PROMPT_DEFS = [
  {
    name: "galcode_write_story_json",
    description: "Guide the host model to write a Galcode story JSON from a user's fan-work idea.",
    arguments: [
      { name: "idea", description: "The user's story idea or theme.", required: true },
      { name: "durationSec", description: "Target video duration in seconds.", required: false }
    ]
  },
  {
    name: "galcode_revision_pass",
    description: "Revise an existing story JSON according to user feedback while preserving renderability.",
    arguments: [
      { name: "feedback", description: "User revision request.", required: true }
    ]
  },
  {
    name: "galcode_fix_validation_errors",
    description: "Fix story JSON after galcode_validate_story reports asset or structure problems.",
    arguments: [
      { name: "errors", description: "Validation errors returned by Galcode.", required: true }
    ]
  },
  {
    name: "galcode_preview_debug",
    description: "Help diagnose a failed compile or preview server using Galcode logs.",
    arguments: [
      { name: "log", description: "Compile output or preview server log excerpt.", required: true }
    ]
  }
];

const runningJobs = new Map();

export async function startMcpServer() {
  await ensureDir(MCP_DIR);
  const transport = new StdioJsonRpcTransport(handleRequest);
  transport.start();
}

class StdioJsonRpcTransport {
  constructor(handler) {
    this.handler = handler;
    this.buffer = Buffer.alloc(0);
  }

  start() {
    process.stdin.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    process.stdin.on("error", () => {});
  }

  drain() {
    while (this.buffer.length > 0) {
      const framed = this.tryReadFramed();
      if (framed) {
        void this.dispatch(framed);
        continue;
      }
      const newline = this.tryReadLine();
      if (newline) {
        void this.dispatch(newline);
        continue;
      }
      return;
    }
  }

  tryReadFramed() {
    const sep = this.buffer.indexOf(Buffer.from("\r\n\r\n"));
    if (sep === -1) return null;
    const header = this.buffer.slice(0, sep).toString("ascii");
    const match = header.match(/content-length:\s*(\d+)/i);
    if (!match) return null;
    const length = Number(match[1]);
    const start = sep + 4;
    const end = start + length;
    if (this.buffer.length < end) return null;
    const payload = this.buffer.slice(start, end).toString("utf8");
    this.buffer = this.buffer.slice(end);
    return payload;
  }

  tryReadLine() {
    if (this.buffer.includes(Buffer.from("\r\n\r\n"))) return null;
    const nl = this.buffer.indexOf(0x0a);
    if (nl === -1) return null;
    const line = this.buffer.slice(0, nl).toString("utf8").trim();
    this.buffer = this.buffer.slice(nl + 1);
    return line || null;
  }

  async dispatch(payload) {
    let message;
    try {
      message = JSON.parse(payload);
    } catch (error) {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: error.message } });
      return;
    }
    if (!Object.hasOwn(message, "id")) {
      await this.handler(message).catch(() => null);
      return;
    }
    try {
      const result = await this.handler(message);
      this.send({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: error.code || -32000,
          message: error.message || String(error)
        }
      });
    }
  }

  send(message) {
    // MCP stdio framing is newline-delimited JSON. The official SDK client
    // only yields complete `\n`-terminated lines, so a Content-Length-framed
    // reply without a trailing newline is never delivered and the client
    // hangs in negotiation.
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

async function handleRequest(message) {
  const method = message.method;
  const params = message.params || {};
  if (method === "initialize") {
    return {
      protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
      capabilities: {
        tools: {},
        resources: {},
        prompts: {}
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION
      }
    };
  }
  if (method === "notifications/initialized" || method?.startsWith("notifications/")) return null;
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: toolDefinitions() };
  if (method === "tools/call") return callTool(params.name, params.arguments || {});
  if (method === "resources/list") return { resources: RESOURCE_DEFS };
  if (method === "resources/read") return readResource(params.uri);
  if (method === "prompts/list") return { prompts: PROMPT_DEFS };
  if (method === "prompts/get") return getPrompt(params.name, params.arguments || {});
  const error = new Error(`Unsupported MCP method: ${method}`);
  error.code = -32601;
  throw error;
}

function toolDefinitions() {
  return [
    {
      name: "galcode_validate_story",
      description: "Validate a Galcode story JSON against known assets, character hints, and renderability rules.",
      inputSchema: {
        type: "object",
        properties: {
          story: { type: "object", description: "Story JSON object. Use this or storyPath." },
          storyPath: { type: "string", description: "Path to story.json under the project root." },
          manifestPath: { type: "string", description: "Optional asset manifest path under the project root." },
          assetsDir: { type: "string", description: "Optional asset directory to index when no manifest exists. Defaults to figure." }
        }
      }
    },
    {
      name: "galcode_compile_story",
      description: "Compile a validated story JSON into a WebGAL project directory. This does not start a preview server.",
      inputSchema: {
        type: "object",
        properties: {
          story: { type: "object", description: "Story JSON object. Use this or storyPath." },
          storyPath: { type: "string", description: "Path to story.json under the project root." },
          outDir: { type: "string", description: "Output directory under the project root. Defaults to outputs/mcp-<timestamp>." },
          manifestPath: { type: "string", description: "Optional asset manifest path." },
          assetsDir: { type: "string", description: "Optional asset directory to index. Defaults to figure." },
          noLive2d: { type: "boolean", description: "Skip archive-based Live2D preparation. Existing manifest Live2D entries remain usable." }
        }
      }
    },
    {
      name: "galcode_preview_start",
      description: "Start a local WebGAL preview server for a compiled Galcode project as a tracked background job. Returns the preview URL once the server is up.",
      inputSchema: {
        type: "object",
        required: ["projectDir"],
        properties: {
          projectDir: { type: "string", description: "Compiled project directory under the project root." },
          port: { type: "number", description: "Port for the preview server. Defaults to a free port starting at 3000." }
        }
      }
    },
    {
      name: "galcode_preview_stop",
      description: "Stop a running preview server job started by galcode_preview_start.",
      inputSchema: {
        type: "object",
        required: ["jobId"],
        properties: {
          jobId: { type: "string", description: "Job id returned by galcode_preview_start." }
        }
      }
    },
    {
      name: "galcode_render_video",
      description: "Record a compiled Galcode project to an mp4 video as a tracked background job using Chromium and ffmpeg, with BGM post-mixing. Returns immediately; poll with galcode_job_status and read logs with galcode_read_log.",
      inputSchema: {
        type: "object",
        required: ["projectDir"],
        properties: {
          projectDir: { type: "string", description: "Compiled project directory under the project root." },
          videoOut: { type: "string", description: "Output mp4 path under the project root. Defaults to <projectDir>/final.mp4." },
          duration: { type: "number", description: "Recording duration in seconds. Defaults to the compiled story timeline." },
          fps: { type: "number", description: "Target frames per second. Defaults to 24 with a connected Chrome browser, otherwise 60." },
          width: { type: "number", description: "Video width. Defaults to 1280." },
          height: { type: "number", description: "Video height. Defaults to 720." },
          mode: { type: "string", enum: ["realtime", "deterministic"], description: "Capture mode. deterministic (default, recommended) advances a virtual frame clock. realtime captures on the wall clock and can stutter under load." },
          browserUrl: { type: "string", description: "Connect to a local Chrome DevTools endpoint such as http://127.0.0.1:9222 for native Android Chrome over adb. Defaults to GALCODE_RECORD_BROWSER_URL when configured." },
          resolution: { type: "number", description: "Stage pixel density (0.25–1). Defaults to 0.5 (quarter pixels, identical layout) on the virtual-clock drivers; pass 1 for native density on hardware GPUs such as Android Chrome." },
          noBgm: { type: "boolean", description: "Skip the BGM post-mix step." }
        }
      }
    },
    {
      name: "galcode_job_status",
      description: "Read the status of any Galcode MCP job (preview or render), including jobs from before a server restart.",
      inputSchema: {
        type: "object",
        required: ["jobId"],
        properties: {
          jobId: { type: "string", description: "Job id returned by galcode_preview_start or galcode_render_video." }
        }
      }
    },
    {
      name: "galcode_cancel_job",
      description: "Cancel an active Galcode MCP job. Render jobs stop gracefully (a valid partial video is kept when possible).",
      inputSchema: {
        type: "object",
        required: ["jobId"],
        properties: {
          jobId: { type: "string", description: "Job id returned by galcode_preview_start or galcode_render_video." }
        }
      }
    },
    {
      name: "galcode_list_outputs",
      description: "List generated Galcode output directories and important files.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Max output directories. Defaults to 20." }
        }
      }
    },
    {
      name: "galcode_read_output",
      description: "Read story.json, WebGAL start.txt, or README from an output directory.",
      inputSchema: {
        type: "object",
        required: ["outputDir", "file"],
        properties: {
          outputDir: { type: "string", description: "Output directory under project root." },
          file: { type: "string", enum: ["story", "script", "readme"], description: "Which generated text to read." },
          maxBytes: { type: "number", description: "Maximum bytes to read. Defaults to 12000." }
        }
      }
    },
    {
      name: "galcode_read_log",
      description: "Read a Galcode MCP job log, or another log file under the project root.",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "MCP job id returned by galcode_preview_start." },
          logPath: { type: "string", description: "Log path under the Galcode project root." },
          tailBytes: { type: "number", description: "Bytes to read from the end of the log. Defaults to 12000." }
        }
      }
    }
  ];
}

async function callTool(name, args) {
  if (name === "galcode_validate_story") return asText(await validateStoryTool(args));
  if (name === "galcode_compile_story") return asText(await compileStoryTool(args));
  if (name === "galcode_preview_start") return asText(await previewStartTool(args));
  if (name === "galcode_preview_stop") return asText(await previewStopTool(args));
  if (name === "galcode_render_video") return asText(await renderVideoTool(args));
  if (name === "galcode_job_status") return asText(await jobStatusTool(args));
  if (name === "galcode_cancel_job") return asText(await cancelJobTool(args));
  if (name === "galcode_list_outputs") return asText(await listOutputsTool(args));
  if (name === "galcode_read_output") return asText(await readOutputTool(args));
  if (name === "galcode_read_log") return asText(await readLogTool(args));
  throw new Error(`Unknown tool: ${name}`);
}

async function readResource(uri) {
  let text;
  let mimeType = "text/plain";
  if (uri === "galcode://characters") {
    mimeType = "application/json";
    text = jsonString({ characters: CHARACTER_CATALOG });
  } else if (uri === "galcode://assets") {
    mimeType = "application/json";
    text = jsonString(await assetSummary());
  } else if (uri === "galcode://story-schema") {
    mimeType = "application/json";
    text = jsonString(STORY_SCHEMA);
  } else if (uri === "galcode://webgal-rules") {
    text = WEBGAL_RULES;
  } else if (uri === "galcode://workflow-guardrails") {
    text = WORKFLOW_GUARDRAILS;
  } else if (uri === "galcode://style-guide") {
    text = STYLE_GUIDE;
  } else if (uri === "galcode://examples") {
    mimeType = "application/json";
    text = jsonString({ examples: [EXAMPLE_STORY] });
  } else if (uri === "galcode://runtime-status") {
    mimeType = "application/json";
    text = jsonString(await runtimeStatus());
  } else {
    throw new Error(`Unknown resource: ${uri}`);
  }
  return { contents: [{ uri, mimeType, text }] };
}

function getPrompt(name, args) {
  if (name === "galcode_write_story_json") {
    return {
      description: "Write a Galcode renderable story JSON.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are writing a Galcode story JSON for a non-commercial fan work.",
              "First read galcode://characters (including profile/avoid), galcode://assets (including directing capabilities), galcode://story-schema, galcode://webgal-rules, and galcode://workflow-guardrails.",
              `User idea: ${args.idea || ""}`,
              `Target duration: ${args.durationSec || 60} seconds; this is a creative target, not a value to force by guessing line timings.`,
              "Design before drafting: fill top-level direction.characterArcs and every scene.direction with a specific goal, obstacle, turn and exitState. Each scene must change what at least one character knows, wants or chooses.",
              "Draft with subtext on important lines and semantic acting on chara figures. Keep gesture and facial expression independent when their contrast reveals subtext. Do not invent raw action IDs or borrow across characters without explicit shared coverage.",
              "Before returning, revise once for causality, each character's voice and avoid list, entry/exit emotional continuity, repetitive dialogue/motions, and the difference between spoken text and subtext.",
              "Use only asset ids that exist in galcode://assets. Return only valid JSON matching galcode://story-schema."
            ].join("\n")
          }
        }
      ]
    };
  }
  if (name === "galcode_revision_pass") {
    return promptText("Revise the current Galcode story JSON using the feedback below. Recheck scene goals/obstacles/turns/exit states, character voice and avoid constraints, line subtext, and semantic acting continuity. Preserve valid asset ids unless a replacement is necessary. Return only the updated JSON.", args.feedback || "");
  }
  if (name === "galcode_fix_validation_errors") {
    return promptText("Fix the Galcode story JSON according to these validation errors. Prefer changing invalid asset ids/actions over changing the user's story intent. Return only JSON.", args.errors || "");
  }
  if (name === "galcode_preview_debug") {
    return promptText("Diagnose this Galcode compile or preview log. Explain the likely cause and the next concrete command/tool call to try.", args.log || "");
  }
  throw new Error(`Unknown prompt: ${name}`);
}

function promptText(prefix, body) {
  return {
    messages: [
      {
        role: "user",
        content: { type: "text", text: `${prefix}\n\n${body}` }
      }
    ]
  };
}

async function validateStoryTool(args) {
  const { story, storyPath } = await readStoryInput(args);
  const manifest = await ensureManifest(args);
  const result = validateStory(story, manifest);
  return {
    ok: result.errors.length === 0,
    storyPath,
    errors: result.errors,
    warnings: result.warnings,
    counts: {
      scenes: Array.isArray(story.scenes) ? story.scenes.length : 0,
      actions: Array.isArray(story.scenes) ? story.scenes.reduce((sum, scene) => sum + (Array.isArray(scene.actions) ? scene.actions.length : 0), 0) : 0
    }
  };
}

async function compileStoryTool(args) {
  const { storyPath, created } = await readStoryInput(args, { writeIfObject: true });
  const manifestPath = await ensureManifestPath(args);
  const outDir = args.outDir
    ? resolveInsideRoot(args.outDir)
    : path.join(ROOT_DIR, "outputs", `mcp-${timestampSlug()}`);
  await ensureDir(outDir);
  const commandArgs = ["compile", storyPath, "--manifest", manifestPath, "--out", outDir];
  if (args.noLive2d) commandArgs.push("--no-live2d");
  const result = await runGalcode(commandArgs, { timeoutMs: 10 * 60 * 1000 });
  return {
    ok: result.code === 0,
    storyPath,
    wroteStoryFile: created,
    manifestPath,
    outDir,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim()
  };
}

async function previewStartTool(args) {
  const projectDir = resolveInsideRoot(requiredString(args.projectDir, "projectDir"));
  if (!fssync.existsSync(path.join(projectDir, "game", "scene", "start.txt"))) {
    throw new Error(`Not a compiled Galcode project directory: ${projectDir}`);
  }
  const jobId = `preview-${timestampSlug()}-${randomUUID().slice(0, 8)}`;
  const logPath = path.join(JOB_DIR, `${jobId}.log`);
  const jobPath = path.join(JOB_DIR, `${jobId}.json`);
  await ensureDir(JOB_DIR);
  const commandArgs = ["preview", projectDir];
  if (args.port) commandArgs.push("--port", String(args.port));

  const job = {
    id: jobId,
    type: "preview",
    status: "starting",
    projectDir,
    logPath,
    command: ["node", GALCODE_BIN, ...commandArgs],
    startedAt: new Date().toISOString()
  };
  await writeJson(jobPath, job);
  const child = spawn(process.execPath, [GALCODE_BIN, ...commandArgs], {
    cwd: ROOT_DIR,
    env: { ...process.env, GALCODE_ROOT: ROOT_DIR },
    stdio: ["ignore", "pipe", "pipe"]
  });
  runningJobs.set(jobId, child);
  const log = await fs.open(logPath, "a");
  const writeLog = async (chunk) => {
    await log.appendFile(chunk).catch(() => {});
  };
  child.stdout.on("data", (chunk) => void writeLog(chunk));
  child.stderr.on("data", (chunk) => void writeLog(chunk));
  child.on("error", async (error) => {
    await writeLog(Buffer.from(`\n[process error] ${error.message}\n`));
  });
  child.on("exit", async (code, signal) => {
    runningJobs.delete(jobId);
    await log.close().catch(() => {});
    const finished = {
      ...job,
      status: code === 0 ? "stopped" : "failed",
      exitCode: code,
      signal,
      finishedAt: new Date().toISOString()
    };
    await writeJson(jobPath, finished).catch(() => {});
  });

  const url = await new Promise((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Preview server did not report a URL within 90s. See log: ${logPath}`));
    }, 90000);
    const onData = (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/Preview URL: (https?:\/\/\S+)/);
      if (match) {
        cleanup();
        resolve(match[1]);
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Preview server exited before reporting a URL (code ${code}). See log: ${logPath}`));
    };
    child.stdout.on("data", onData);
    child.on("exit", onExit);
  }).catch((error) => {
    child.kill("SIGTERM");
    throw error;
  });

  // vite can briefly 404 while it re-optimizes dependencies on cold start;
  // only report the URL once it serves the page a few times in a row.
  const readyDeadline = Date.now() + 20000;
  let stableHits = 0;
  while (Date.now() < readyDeadline && stableHits < 3) {
    const ok = await fetch(url).then((response) => response.ok).catch(() => false);
    stableHits = ok ? stableHits + 1 : 0;
    if (stableHits >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 600));
  }

  job.status = "running";
  job.url = url;
  await writeJson(jobPath, job);
  return {
    ok: true,
    jobId,
    status: "running",
    projectDir,
    url,
    logPath,
    message: "Preview server is running. Use galcode_preview_stop to stop it."
  };
}

async function previewStopTool(args) {
  const jobId = requiredString(args.jobId, "jobId");
  const child = runningJobs.get(jobId);
  if (!child) {
    return {
      ok: false,
      jobId,
      message: "Preview job is not active in this MCP server process. It may have stopped already or the server was restarted."
    };
  }
  // `galcode preview` traps SIGTERM and tears down the dev-server process
  // group itself, so a plain signal to the direct child is sufficient.
  child.kill("SIGTERM");
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 10000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited) child.kill("SIGKILL");
  return { ok: true, jobId, status: "stopped" };
}

// galcode_render_video: spawn `galcode cli record` as a tracked finite job.
// The child is detached on POSIX so killChildTree can reach the whole group;
// graceful stop still goes through galcode's own SIGTERM handler (it finalizes
// ffmpeg and tree-kills the vite/chrome groups it spawned).
export async function renderVideoTool(args) {
  const mode = args.mode !== undefined ? String(args.mode) : "";
  if (mode && !["realtime", "deterministic"].includes(mode)) {
    throw new Error(`Unknown mode: ${mode}. Use realtime or deterministic.`);
  }
  const projectDir = resolveInsideRoot(requiredString(args.projectDir, "projectDir"));
  if (!fssync.existsSync(path.join(projectDir, "game", "scene", "start.txt"))) {
    throw new Error(`Not a compiled Galcode project directory: ${projectDir}`);
  }
  const videoOut = args.videoOut
    ? resolveInsideRoot(args.videoOut)
    : path.join(projectDir, "final.mp4");
  const browserUrl = resolveRecorderBrowserUrl(args);
  const previousOutput = await fs.stat(videoOut).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });

  const jobId = `record-${timestampSlug()}-${randomUUID().slice(0, 8)}`;
  const logPath = path.join(JOB_DIR, `${jobId}.log`);
  const jobPath = path.join(JOB_DIR, `${jobId}.json`);
  await ensureDir(JOB_DIR);

  const commandArgs = ["cli", "record", projectDir, "--video-out", videoOut];
  if (args.duration) commandArgs.push("--duration", String(args.duration));
  if (args.fps) commandArgs.push("--fps", String(args.fps));
  if (args.width) commandArgs.push("--width", String(args.width));
  if (args.height) commandArgs.push("--height", String(args.height));
  if (mode) commandArgs.push("--mode", mode);
  if (browserUrl) commandArgs.push("--browser-url", browserUrl);
  if (args.resolution) commandArgs.push("--resolution", String(args.resolution));
  if (args.noBgm) commandArgs.push("--no-bgm");

  const job = {
    id: jobId,
    type: "record",
    status: "starting",
    projectDir,
    videoOut,
    logPath,
    command: ["node", GALCODE_BIN, ...commandArgs],
    startedAt: new Date().toISOString()
  };
  await writeJson(jobPath, job);

  const child = spawn(process.execPath, [GALCODE_BIN, ...commandArgs], {
    cwd: ROOT_DIR,
    env: { ...process.env, GALCODE_ROOT: ROOT_DIR },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32"
  });
  runningJobs.set(jobId, child);
  const log = await fs.open(logPath, "a");
  const writeLog = async (chunk) => {
    await log.appendFile(chunk).catch(() => {});
  };
  child.stdout.on("data", (chunk) => void writeLog(chunk));
  child.stderr.on("data", (chunk) => void writeLog(chunk));
  child.on("error", (error) => void writeLog(Buffer.from(`\n[process error] ${error.message}\n`)));
  child.on("exit", async (code, signal) => {
    runningJobs.delete(jobId);
    await log.close().catch(() => {});
    const output = fssync.statSync(videoOut, { throwIfNoEntry: false });
    const produced = Boolean(output?.size && (output.ino !== previousOutput?.ino || output.mtimeMs !== previousOutput?.mtimeMs || output.size !== previousOutput?.size));
    await writeJson(jobPath, {
      ...job,
      pid: child.pid,
      status: code === 0 ? "completed" : produced ? "completed-partial" : "failed",
      exitCode: code,
      signal,
      producedVideo: produced,
      finishedAt: new Date().toISOString()
    }).catch(() => {});
  });

  job.status = "running";
  job.pid = child.pid;
  await writeJson(jobPath, job);
  return {
    ok: true,
    jobId,
    status: "running",
    projectDir,
    videoOut,
    logPath,
    message: "Recording is running. Poll galcode_job_status; read progress with galcode_read_log; stop it with galcode_cancel_job (a valid partial video is kept when possible)."
  };
}

async function readJobFile(jobId) {
  const jobPath = path.join(JOB_DIR, `${safeName(requiredString(jobId, "jobId"))}.json`);
  if (!isInside(JOB_DIR, jobPath) || !fssync.existsSync(jobPath)) throw new Error(`Unknown job: ${jobId}`);
  return JSON.parse(await fs.readFile(jobPath, "utf8"));
}

export async function jobStatusTool(args) {
  const job = await readJobFile(args.jobId);
  const liveChild = runningJobs.get(job.id);
  let alive = Boolean(liveChild);
  // After an MCP server restart the job file is all we have; the recorded pid
  // lets us still tell a genuinely-running job apart from an interrupted one.
  if (!alive && typeof job.pid === "number" && ["starting", "running"].includes(job.status)) {
    try { process.kill(job.pid, 0); alive = true; } catch { /* not alive */ }
  }
  return {
    jobId: job.id,
    type: job.type,
    status: job.status,
    active: alive,
    projectDir: job.projectDir,
    url: job.url,
    videoOut: job.videoOut,
    producedVideo: job.producedVideo,
    exitCode: job.exitCode,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    logPath: job.logPath
  };
}

export async function cancelJobTool(args) {
  const job = await readJobFile(args.jobId);
  const child = runningJobs.get(job.id);
  if (!child) {
    return {
      ok: false,
      jobId: job.id,
      status: job.status,
      message: "Job is not active in this MCP server process. It may have finished already or the server was restarted."
    };
  }
  killChildTree(child, "SIGTERM");
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 10000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited) killChildTree(child, "SIGKILL");
  return {
    ok: true,
    jobId: job.id,
    status: "cancelled",
    graceful: exited,
    message: exited
      ? "Job stopped gracefully. For render jobs, a valid partial video is kept when ffmpeg had already written output."
      : "Job did not exit within 10s of SIGTERM; escalated to SIGKILL (a partial video may be missing its finalization)."
  };
}

async function listOutputsTool(args) {
  const outputsDir = path.join(ROOT_DIR, "outputs");
  const limit = Math.max(1, Math.min(200, Number(args.limit || 20)));
  if (!fssync.existsSync(outputsDir)) return { outputs: [] };
  const entries = await fs.readdir(outputsDir, { withFileTypes: true });
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(outputsDir, entry.name);
    const stat = await fs.stat(dir).catch(() => null);
    dirs.push({
      name: entry.name,
      dir,
      updatedAt: stat?.mtime?.toISOString?.() || "",
      story: fssync.existsSync(path.join(dir, "story.json")),
      script: fssync.existsSync(path.join(dir, "game", "scene", "start.txt"))
    });
  }
  dirs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { outputs: dirs.slice(0, limit) };
}

async function readOutputTool(args) {
  const outputDir = resolveInsideRoot(requiredString(args.outputDir, "outputDir"));
  const file = requiredString(args.file, "file");
  const maxBytes = boundedBytes(args.maxBytes, 12000, 1000, 100000);
  const candidates = {
    story: path.join(outputDir, "story.json"),
    script: path.join(outputDir, "game", "scene", "start.txt"),
    readme: path.join(outputDir, "README.md")
  };
  const target = candidates[file];
  if (!target) throw new Error(`Unsupported output file selector: ${file}`);
  if (!isInside(outputDir, target) || !fssync.existsSync(target)) throw new Error(`Output file not found: ${target}`);
  return {
    outputDir,
    file,
    path: target,
    text: await readHead(target, maxBytes)
  };
}

async function readLogTool(args) {
  const tailBytes = boundedBytes(args.tailBytes, 12000);
  let logPath = "";
  if (args.jobId) {
    const jobPath = path.join(JOB_DIR, `${safeName(args.jobId)}.json`);
    if (!isInside(JOB_DIR, jobPath) || !fssync.existsSync(jobPath)) throw new Error(`Unknown job: ${args.jobId}`);
    const job = JSON.parse(await fs.readFile(jobPath, "utf8"));
    logPath = job.logPath;
  } else if (args.logPath) {
    logPath = resolveInsideRoot(args.logPath);
  } else {
    throw new Error("Pass jobId or logPath.");
  }
  if (!isInside(ROOT_DIR, logPath) || !fssync.existsSync(logPath)) throw new Error(`Log not found: ${logPath}`);
  return {
    logPath,
    text: await readTail(logPath, tailBytes)
  };
}

export function validateStory(story, manifest) {
  const errors = [];
  const warnings = [];
  const assets = new Map((manifest.assets || []).map((asset) => [asset.id, asset]));
  if (!story || typeof story !== "object") {
    errors.push("Story must be an object.");
    return { errors, warnings };
  }
  if (!story.title) warnings.push("Story title is missing.");
  if (!Array.isArray(story.scenes) || story.scenes.length === 0) {
    errors.push("Story must contain at least one scene.");
    return { errors, warnings };
  }
  const positions = new Set(["left", "center", "right"]);
  story.scenes.forEach((scene, sceneIndex) => {
    const sceneLabel = `scene[${sceneIndex}]`;
    if (!Array.isArray(scene.actions)) {
      errors.push(`${sceneLabel}.actions must be an array.`);
      return;
    }
    if (scene.backgroundAssetId) {
      const asset = assets.get(scene.backgroundAssetId);
      if (!asset) errors.push(`${sceneLabel}.backgroundAssetId does not exist: ${scene.backgroundAssetId}`);
      else if (asset.kind !== "background") warnings.push(`${sceneLabel}.backgroundAssetId points to ${asset.kind}, expected background.`);
    }
    if (scene.bgmAssetId) {
      const asset = assets.get(scene.bgmAssetId);
      if (!asset) errors.push(`${sceneLabel}.bgmAssetId does not exist: ${scene.bgmAssetId}`);
      else if (asset.kind !== "bgm") warnings.push(`${sceneLabel}.bgmAssetId points to ${asset.kind}, expected bgm.`);
    }
    const occupied = new Map();
    for (const [actionIndex, action] of scene.actions.entries()) {
      const label = `${sceneLabel}.actions[${actionIndex}]`;
      if (!action || typeof action !== "object") {
        errors.push(`${label} must be an object.`);
        continue;
      }
      if (action.type === "figure") {
        if (!positions.has(action.position)) errors.push(`${label}.position must be left, center, or right.`);
        if (action.transform !== undefined) {
          const t = action.transform;
          const shorthand = t && typeof t === "object" && ("x" in t || "y" in t || "scale" in t);
          const rawFrame = t && typeof t === "object" && t.position && typeof t.position === "object";
          if (!shorthand && !rawFrame) {
            errors.push(`${label}.transform must be an object like { x: -200, y: 505, scale: 1.9 } or { position: { x, y }, scale: { x, y } }.`);
          }
        }
        // Removal intent: character='none' OR assetId='none' (both forms are
        // compiled to changeFigure:none — see compileAction).
        if (String(action.character || "").toLowerCase() === "none" || action.assetId === "none") {
          occupied.delete(action.position);
          continue;
        }
        if (!action.assetId) {
          errors.push(`${label}.assetId is required for figure actions.`);
          continue;
        }
        const asset = assets.get(action.assetId);
        if (!asset) {
          errors.push(`${label}.assetId does not exist: ${action.assetId}`);
          continue;
        }
        const previous = occupied.get(action.position);
        if (previous && previous !== action.character) {
          warnings.push(`${label} replaces ${previous} at ${action.position}; insert a character='none' figure action first for cleaner WebGAL output.`);
        }
        occupied.set(action.position, action.character);
        if (asset.kind === "live2d") {
          if (!action.motion && !action.acting) errors.push(`${label}.motion or acting is required for Live2D asset ${asset.id}.`);
          if (!action.expression && !action.acting) errors.push(`${label}.expression or acting is required for Live2D asset ${asset.id}.`);
          if (asset.pack === "chara" && asset.directing) {
            try {
              resolveLive2DFigure(action, asset);
            } catch (error) {
              errors.push(`${label}: ${error.message}`);
            }
          } else {
            for (const [field, listed] of [["motion", asset.motions], ["expression", asset.expressions]]) {
              const value = action[field];
              if (!value || !Array.isArray(listed) || !listed.length || listed.includes(value)) continue;
              if (asset.pack === "chara" && value.includes("/")) {
                if (!CHARA_SHARED_NAME_PATTERN.test(value)) {
                  errors.push(`${label}.${field} '${value}' uses a cross-character name without the required prefix (expected like A05_素世/exp_smile01).`);
                }
              } else {
                warnings.push(`${label}.${field} '${value}' is not listed on asset ${asset.id}.`);
              }
            }
          }
        }
      } else if (action.type === "line") {
        if (!action.speaker) warnings.push(`${label}.speaker is missing.`);
        if (!action.text) errors.push(`${label}.text is required.`);
      } else if (action.type === "narration") {
        if (!action.text) errors.push(`${label}.text is required.`);
      } else if (action.type === "wait") {
        if (!(Number(action.durationSec) > 0)) warnings.push(`${label}.durationSec should be greater than 0.`);
      } else {
        errors.push(`${label}.type is unsupported: ${action.type}`);
      }
    }
  });
  const targetDuration = Number(story.durationSec);
  const hasDialogue = story.scenes.some((scene) => (scene.actions || []).some((action) => action?.type === "line" || action?.type === "narration"));
  if (hasDialogue && Number.isFinite(targetDuration) && targetDuration > 0) {
    const timing = buildStoryTiming(story);
    const tolerance = Math.max(3, timing.totalDurationSec * 0.15);
    if (Math.abs(targetDuration - timing.totalDurationSec) > tolerance) {
      warnings.push(`durationSec target ${targetDuration}s differs from the computed recording timeline ${timing.totalDurationSec.toFixed(1)}s; the timeline is authoritative.`);
    }
  }
  return { errors, warnings };
}

async function readStoryInput(args, options = {}) {
  if (args.story && typeof args.story === "object") {
    if (!options.writeIfObject) return { story: args.story, storyPath: "" };
    await ensureDir(STORY_DIR);
    const storyPath = path.join(STORY_DIR, `story-${timestampSlug()}-${randomUUID().slice(0, 8)}.json`);
    await writeJson(storyPath, args.story);
    return { story: args.story, storyPath, created: true };
  }
  if (!args.storyPath) throw new Error("Pass story or storyPath.");
  const storyPath = resolveInsideRoot(args.storyPath);
  const story = JSON.parse(await fs.readFile(storyPath, "utf8"));
  return { story, storyPath, created: false };
}

async function ensureManifest(args = {}) {
  const manifestPath = await ensureManifestPath(args);
  return JSON.parse(await fs.readFile(manifestPath, "utf8"));
}

// 素材根：figure/ 下真正该被索引的目录。外部素材库（figure/mygoxmujica_archive 等）
// 是动辄十几万文件的完整归档，其中绝大部分是动作/表情/部件碎片，索引一次要跑四分多
// 钟、写出 120MB 以上的清单，而 App 侧只消费 background/figure/bgm/live2d 四类。
// 所以默认只扫具名子目录。
const DEFAULT_INDEX_SUBDIRS = ["chara", "背景", "tachie", "bgm"];

// 本次索引实际会扫到的根（用于判断旧清单是否还新鲜）。没有一个具名子目录存在时
// 退回整个素材目录，和索引命令的行为保持一致。
function indexRootsFor(assetsDir) {
  const roots = DEFAULT_INDEX_SUBDIRS.map((sub) => path.join(assetsDir, sub))
    .filter((dir) => fssync.existsSync(dir));
  return roots.length > 0 ? roots : [assetsDir];
}

async function ensureManifestPath(args = {}) {
  if (args.manifestPath) {
    const manifestPath = resolveInsideRoot(args.manifestPath);
    if (!fssync.existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`);
    return manifestPath;
  }
  // 旧清单能不能复用，取决于它是否已经覆盖当前素材现状。以前这里是
  // `if (existsSync(DEFAULT_MANIFEST)) return`，于是用户新放进 figure/chara 的模型
  // 永远扫不到，App 会一直报「Live2D 数量 0」。现在要求清单不早于素材根的最新
  // mtime 才复用，否则重新索引。
  const assetsDir = args.assetsDir ? resolveInsideRoot(args.assetsDir) : path.join(ROOT_DIR, "figure");
  if (!fssync.existsSync(assetsDir)) {
    await writeJson(DEFAULT_MANIFEST, emptyManifest());
    return DEFAULT_MANIFEST;
  }
  const roots = indexRootsFor(assetsDir);
  if (fssync.existsSync(DEFAULT_MANIFEST) && (await manifestCoversRoots(DEFAULT_MANIFEST, assetsDir, roots))) {
    return DEFAULT_MANIFEST;
  }
  await ensureDir(path.dirname(DEFAULT_MANIFEST));
  const result = await runGalcode(
    ["index", "--assets", assetsDir, "--only", DEFAULT_INDEX_SUBDIRS.join(","), "--out", DEFAULT_MANIFEST],
    { timeoutMs: 15 * 60 * 1000 }
  );
  if (result.code !== 0) {
    throw new Error(`Failed to index assets: ${result.stderr || result.stdout}`);
  }
  return DEFAULT_MANIFEST;
}

// 清单是否仍然反映素材现状：扫过的根与第一层裁剪范围必须和本轮一致，且
// generatedAt 不早于这些根的最新 mtime。任一不满足就判为过期、重新索引。
async function manifestCoversRoots(manifestPath, assetsDir, roots) {
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    return false;
  }
  const resolvedAssets = path.resolve(assetsDir);
  const indexed = (manifest.roots || []).map((root) => path.resolve(root));
  const indexedOnly = (manifest.only || []).slice().sort().join(",");
  const wantedOnly = DEFAULT_INDEX_SUBDIRS.slice().sort().join(",");
  // 整目录索引（旧写法、或 figure/ 下没有任何具名子目录）覆盖一切；否则要求
  // 逐个根都在，且裁剪范围相同——换了范围就是另一份清单，不能拿来充数。
  const coversAll = indexed.length === 1 && indexed[0] === resolvedAssets;
  if (!coversAll) {
    if (!roots.every((root) => indexed.includes(path.resolve(root)))) return false;
  }
  // 裁剪范围必须一致：整目录索引（only 为 null）是超集，可以复用；只要清单记录过
  // 裁剪范围，就必须与当前想要的范围完全相同，否则那是另一份清单，拿来充数会让
  // 被裁掉的那几类素材凭空消失。
  if (manifest.only && indexedOnly !== wantedOnly) return false;
  const generatedAt = Date.parse(manifest.generatedAt || "");
  if (!Number.isFinite(generatedAt)) return false;
  for (const root of roots) {
    const latest = await newestMtimeMs(root, 0, 3);
    if (latest > generatedAt + 1000) return false;
  }
  return true;
}

// 只看目录树的上层：往素材包里塞一个新角色会改到 chara/<角色名> 这一层，
// 而模型内部的贴图/动作微调不该每次都触发全量重扫。depth 控制看几层。
async function newestMtimeMs(target, depth = 0, maxDepth = 3) {
  let newest = 0;
  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    return newest;
  }
  newest = stat.mtimeMs;
  if (depth >= maxDepth || !stat.isDirectory()) return newest;
  let entries;
  try {
    entries = await fs.readdir(target, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const childNewest = await newestMtimeMs(path.join(target, entry.name), depth + 1, maxDepth);
    if (childNewest > newest) newest = childNewest;
  }
  return newest;
}

async function assetSummary() {
  const manifest = await ensureManifest({});
  const assets = manifest.assets || [];
  const pick = (kind, limit = 200) => assets
    .filter((asset) => asset.kind === kind)
    .slice(0, limit)
    .map(publicAsset);
  return {
    generatedAt: manifest.generatedAt,
    counts: manifest.counts || {},
    backgrounds: pick("background", 500),
    bgm: pick("bgm", 500),
    figures: pick("figure", 300),
    live2d: assets.filter((asset) => asset.kind === "live2d").map((asset) => ({
      ...publicAsset(asset),
      characterKey: asset.characterKey,
      pack: asset.pack || "",
      // chara 包:motions/expressions 是原生裸名;跨角色共享库只报数量(完整清单见 figure/chara/表情动作总表.md)
      motions: (asset.motions || []).slice(0, 32),
      expressions: (asset.expressions || []).slice(0, 32),
      ...(asset.pack === "chara" ? {
        sharedMotions: asset.sharedMotions || 0,
        sharedExpressions: asset.sharedExpressions || 0
      } : {}),
      ...(asset.directing ? { directing: summarizeDirecting(asset) } : {}),
      live2dVersion: asset.live2dVersion
    })),
    characterGuide: buildCharacterGuide(assets)
  };
}

function publicAsset(asset) {
  return {
    id: asset.id,
    kind: asset.kind,
    name: asset.name,
    fileName: asset.fileName,
    relativePath: asset.relativePath,
    characterHint: asset.characterHint,
    tags: asset.tags || []
  };
}

function buildCharacterGuide(assets) {
  return CHARACTER_CATALOG.map((character) => {
    const live2d = assets
      .filter((asset) => asset.kind === "live2d" && [asset.characterHint, asset.relativePath, asset.name].some((value) => matchesCharacter(value, character)))
      .slice(0, 20)
      .map((asset) => ({
        id: asset.id,
        name: asset.name,
        motions: (asset.motions || []).slice(0, 12),
        expressions: (asset.expressions || []).slice(0, 12),
        ...(asset.directing ? { directing: summarizeDirecting(asset) } : {}),
        relativePath: asset.relativePath
      }));
    return { key: character.key, displayName: character.displayName, aliases: character.aliases, writingNotes: character.writingNotes, ...(character.profile ? { profile: character.profile } : {}), live2d };
  });
}

function matchesCharacter(value, character) {
  const text = String(value || "").toLowerCase();
  if (!text) return false;
  if (text.includes(character.key)) return true;
  return character.aliases.some((alias) => text.includes(String(alias).toLowerCase()));
}

async function runtimeStatus() {
  const webgalDir = path.join(ROOT_DIR, "vendor", "webgal-mygo", "packages", "webgal");
  const live2dLib = path.join(webgalDir, "public", "lib");
  const coreProbe = probeCubismCoreGeneration(live2dLib);
  const browser = await recorderBrowserStatus();
  return {
    rootDir: ROOT_DIR,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    ffmpeg: await commandVersion("ffmpeg", ["-version"]),
    webgalPackage: fssync.existsSync(path.join(webgalDir, "package.json")),
    webgalNodeModules: fssync.existsSync(path.join(webgalDir, "node_modules")),
    live2dRuntime: {
      bundled: false,
      reason: "Live2D SDK/runtime is copyrighted and is not redistributed by the public repository.",
      libDir: live2dLib,
      files: {
        "live2d.min.js": fssync.existsSync(path.join(live2dLib, "live2d.min.js")),
        "live2dcubismcore.min.js": coreProbe.present
      },
      // chara pack models are Cubism 5 (moc3 format v5) and need the Cubism 5
      // core; generation is a size heuristic — the record command probes the
      // page authoritatively before capturing.
      cubismCore: {
        generation: coreProbe.generation,
        heuristic: coreProbe.heuristic,
        bytes: coreProbe.bytes,
        note: `${coreProbe.note}; chara pack models (moc3 v5) require generation 5`
      }
    },
    recorderBrowser: {
      kind: "chrome-headless-shell",
      installed: browser.installed,
      ok: browser.ok,
      buildId: browser.buildId || null,
      note: browser.detail
    }
  };
}

async function commandVersion(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk.toString(); });
    child.stderr.on("data", (chunk) => { text += chunk.toString(); });
    child.on("error", () => resolve({ found: false, text: "" }));
    child.on("exit", (code) => resolve({ found: code === 0, text: text.split(/\r?\n/)[0] || "" }));
  });
}

function runGalcode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GALCODE_BIN, ...args], {
      cwd: ROOT_DIR,
      env: { ...process.env, GALCODE_ROOT: ROOT_DIR },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error(`Galcode command timed out: ${args.join(" ")}`));
        }, options.timeoutMs)
      : null;
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      if (timeout) clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      if (timeout) clearTimeout(timeout);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function asText(value) {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : jsonString(value)
      }
    ]
  };
}

function jsonString(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function emptyManifest() {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    roots: [],
    counts: {},
    assets: []
  };
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function writeJson(file, data) {
  await ensureDir(path.dirname(file));
  await fs.writeFile(file, jsonString(data), "utf8");
}

async function readHead(file, maxBytes) {
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.slice(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function readTail(file, maxBytes) {
  if (!file || !fssync.existsSync(file)) return "";
  const stat = await fs.stat(file);
  const start = Math.max(0, stat.size - maxBytes);
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.slice(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function resolveInsideRoot(inputPath) {
  const resolved = path.resolve(ROOT_DIR, String(inputPath));
  if (!isInside(ROOT_DIR, resolved)) {
    throw new Error(`Path must stay inside Galcode project root: ${inputPath}`);
  }
  return resolved;
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function requiredString(value, name) {
  if (!value || typeof value !== "string") throw new Error(`Missing required string argument: ${name}`);
  return value;
}

function boundedBytes(value, fallback, min = 1000, max = 200000) {
  const parsed = Number(value || fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function safeName(value) {
  return String(value).replace(/[^a-zA-Z0-9_.-]/g, "_");
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
