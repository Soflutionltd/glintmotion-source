import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize } from "node:path";
import { colorMatch, readColorProbe, writeColorProbe } from "./color-match.mjs";
import { addEffectArgs, loadEffectsCatalog, searchEffects } from "./effects.mjs";
import { addGoogleFont, DEFAULT_SUBSETS } from "./google-fonts.mjs";
import { importKind, importLottie, prepareRemotionImport } from "./imports.mjs";
import {
  applyScene,
  findLibraryItem,
  installComponent,
  libraryDetails,
  loadLibrary,
} from "./library.mjs";
import { DELIVERY_PRESETS, probeMedia, runFfmpeg } from "./media.mjs";
import { checkVariableValues, setVariables } from "./project-variables.mjs";
import {
  cancelSimulatorTake,
  DEFAULT_FPS,
  fitVideoIntoScene,
  MAX_TAKE_SECONDS,
  saveTake,
  startSimulatorTake,
  stopSimulatorTake,
} from "./takes.mjs";
import { MAX_SERIES, readVariables, SERIES_FILE } from "./templates.mjs";
import { importTimeline } from "./timeline-import.mjs";
import {
  analyzeReference,
  readShots,
  REFERENCE_DIR,
  RESOLUTION_SIZES,
  retimeShots,
  snapCuts,
  writeReferenceProject,
} from "./reference.mjs";

/** Engine commands an agent may run. Rendering has its own job tool; the rest open UIs, accounts or the network. */
export const CLI_COMMANDS = [
  "add",
  "audio",
  "beats",
  "catalog",
  "check",
  "clean",
  "compare",
  "compositions",
  "diff",
  "doctor",
  "figma",
  "grade-compare",
  "history",
  "info",
  "inspect",
  "keyframes",
  "layout",
  "lint",
  "media-treatment",
  "media-use",
  "normalize-audio",
  "remove-background",
  "snapshot",
  "timeline",
  "transcribe",
  "tts",
];
const CLI_TIMEOUT_S = 120;
const CLI_MAX_TIMEOUT_S = 900;
const OUTPUT_TAIL = 30_000;
const RENDER_WAIT_S = 50;
const MAX_WAIT_S = 600;
const MAX_SHEET_FRAMES = 24;
const MAX_SERIES_TIMES = 8;
const MOTION_TWEENS = 120;
const MAX_MOTION_TWEENS = 400;
const FRAME_FETCH_PARALLEL = 3;
const MEDIA_VIEWS = ["probe", "loudness", "waveform", "filmstrip"];
const SESSION_ACTIONS = ["begin", "end", "undo", "changes", "list", "show", "set"];
const EFFECT_SOURCES = ["library", "glintmotion", "hyperframes"];
const SHARE_FOLDERS = ["renders", "snapshots"];
const SIGNED_UPLOAD_PATH = "/storage/v1/object/upload/sign/";
const UPLOAD_TYPES = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const IMPORT_DIR = "assets/generated";
const IMPORT_TYPES = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
};
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;
const GRADES_DIR = "assets/grades";
const TAKE_ACTIONS = ["start", "stop", "cancel"];
const REFERENCE_ACTIONS = ["analyze", "build", "snap"];
const TAKE_FIT_PROPERTIES = {
  video: {
    type: "string",
    description: "id of the <video> element in the scene that plays the take.",
  },
  composition: {
    type: "string",
    description: "Project-relative composition file. Default index.html.",
  },
  name: {
    type: "string",
    description: "File name for the take, e.g. 'switch'. Saved as <name>.mp4.",
  },
  output: {
    type: "string",
    description:
      "Project-relative .mp4 path, e.g. assets/rec/en/switch.mp4. Overrides name and the default folder.",
  },
  rewire: {
    type: "boolean",
    default: true,
    description:
      "false saves the file without touching the composition, for a variant (another language) fed through the video's variable at render time.",
  },
  from: {
    type: "number",
    minimum: 0,
    default: 0,
    description: "Skip this many seconds at the start of the file.",
  },
  fps: { type: "number", minimum: 1, maximum: 120, default: DEFAULT_FPS },
};

export const text = (value) => ({
  content: [
    { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
  ],
});
export const failure = (message) => ({ content: [{ type: "text", text: message }], isError: true });
const image = (buffer, mimeType) => ({ type: "image", data: buffer.toString("base64"), mimeType });

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const tail = (value, size) => (value.length > size ? `…${value.slice(-size)}` : value);

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function parseJson(output) {
  const trimmed = output.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const last = trimmed
      .split("\n")
      .reverse()
      .find((line) => line.startsWith("{"));
    try {
      return last ? JSON.parse(last) : null;
    } catch {
      return null;
    }
  }
}

function frameRate(value) {
  const [num, den] = String(value ?? "")
    .split("/")
    .map(Number);
  return num && den ? Math.round((num / den) * 1000) / 1000 : null;
}

function summarizeProbe(file, probe) {
  const format = probe.format ?? {};
  return {
    file,
    container: format.format_name ?? null,
    durationSeconds: Number(format.duration) || null,
    sizeBytes: Number(format.size) || null,
    bitRate: Number(format.bit_rate) || null,
    streams: (probe.streams ?? []).map((stream) => ({
      index: stream.index,
      type: stream.codec_type,
      codec: stream.codec_name,
      durationSeconds: Number(stream.duration) || null,
      ...(stream.codec_type === "video" && {
        width: stream.width,
        height: stream.height,
        fps: frameRate(stream.avg_frame_rate),
        pixelFormat: stream.pix_fmt,
        // VP9 in WebM keeps alpha in a side stream and only says so in a tag.
        alpha:
          /^(yuva|gbrap|ya\d|rgba|argb|bgra|abgr)/.test(String(stream.pix_fmt ?? "")) ||
          stream.tags?.alpha_mode === "1",
      }),
      ...(stream.codec_type === "audio" && {
        sampleRate: Number(stream.sample_rate) || null,
        channels: stream.channels,
        channelLayout: stream.channel_layout ?? null,
      }),
    })),
  };
}

function loudnessOf(stderr) {
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const read = (pattern) => {
    const match = pattern.exec(summary);
    return match ? Number(match[1]) : null;
  };
  return {
    integratedLufs: read(/I:\s+(-?[\d.]+) LUFS/),
    loudnessRangeLu: read(/LRA:\s+(-?[\d.]+) LU/),
    truePeakDbfs: read(/Peak:\s+(-?[\d.]+) dBFS/),
  };
}

export const AGENT_TOOLS = [
  {
    name: "glintmotion_create_project",
    description:
      "Create a new, blank Glintmotion project folder and open it in the studio. Returns its path.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Folder name: letters, digits, spaces, dashes, dots.",
        },
        resolution: {
          type: "string",
          enum: ["portrait", "post", "landscape", "square"],
          default: "portrait",
          description:
            "portrait 1080×1920, post 1080×1350 (Instagram feed), landscape 1920×1080, square 1080×1080.",
        },
        parent: {
          type: "string",
          description: "Absolute folder to create it in. Default ~/Movies/Glintmotion.",
        },
        template: {
          type: "string",
          description:
            "Start from a ready scene instead of a blank page: a name glintmotion_effects lists with kind 'scene'. It sets the resolution.",
        },
        open: { type: "boolean", default: true },
      },
      required: ["name"],
    },
  },
  {
    name: "glintmotion_session",
    description: [
      "Group your edits into one undoable turn in the project's history, and see what the person changed.",
      "begin {label} before editing; end when done; undo reverts your whole last turn (or one `entry`);",
      "changes lists what was changed since your last turn (by the person or other agents);",
      "list shows the newest entries; show {entry, diff} shows one entry's files;",
      "set {variables} changes several of the project's variables together as one undoable entry: every value is",
      "checked first, and one refused value leaves the project untouched. Without variables, set lists them.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: SESSION_ACTIONS },
        label: {
          type: "string",
          description: "For begin: what this turn does, e.g. 'Tighten intro timing'.",
        },
        agent: { type: "string", description: "Your name in the history. Default 'Agent'." },
        entry: { type: "string", description: "For undo/show: an entry id (or prefix) from list." },
        diff: { type: "boolean", description: "For show: include a text diff." },
        variables: {
          type: "object",
          description: 'For set: values by variable id, e.g. {"payments": 24}.',
        },
      },
      required: ["action"],
    },
  },
  {
    name: "glintmotion_check",
    description: [
      "Audit the open project the way a reviewer would: lint, layout overlaps, text contrast, broken or",
      "browser-hostile media, sampled across the timeline. Returns the engine's JSON report.",
      "Run it after editing and before rendering.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        strict: { type: "boolean", description: "Also fail on warnings." },
        at: {
          type: "array",
          items: { type: "number", minimum: 0 },
          description: "Extra times to sample (s).",
        },
        fix: {
          type: "boolean",
          description:
            "First rewrite the project files to apply the findings marked fixable (eases that freeze text, text scale origin, will-change on scaled text). Call inside a glintmotion_session so it can be undone.",
        },
        variables: {
          type: "object",
          description:
            "Check with these variable values, e.g. one row of series.json, so a long headline is caught before export.",
        },
      },
    },
  },
  {
    name: "glintmotion_motion_check",
    description: [
      "Watch every moving element frame by frame, the way the render will draw it, and report motion that",
      "reads badly: stall (stops then moves again), tail_tick (settles, jumps one more pixel, stops),",
      "early_finish / late_start (a third or more of the tween shows no movement), judder (text that shakes",
      "while it scales or moves). Each finding gives the target, its tween's times, the per-frame pattern",
      "(m = moved, = same pixels) and a fix. Each element is measured alone, so grain and video do not hide",
      "anything. Run it after glintmotion_check when the video has text in motion. About 0.3 s per tween.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "number",
          minimum: 0,
          description: "Only tweens running after this time (s).",
        },
        to: {
          type: "number",
          minimum: 0,
          description: "Only tweens starting before this time (s).",
        },
        max_tweens: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MOTION_TWEENS,
          default: MOTION_TWEENS,
        },
      },
    },
  },
  {
    name: "glintmotion_contact_sheet",
    description: [
      "One image showing the whole video as a grid of frames, so you can judge pacing, layout and",
      "consistency at a glance instead of capturing frames one by one. Frames are rendered from the files",
      "on disk. Saved under snapshots/ and returned as an image with the time of each tile (row by row).",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, maximum: MAX_SHEET_FRAMES, default: 8 },
        times: {
          type: "array",
          items: { type: "number", minimum: 0 },
          maxItems: MAX_SHEET_FRAMES,
          description: "Exact times in seconds instead of evenly spaced ones.",
        },
        columns: { type: "integer", minimum: 1, maximum: 8, default: 4 },
        width: {
          type: "integer",
          minimum: 120,
          maximum: 960,
          default: 360,
          description: "Tile width (px).",
        },
      },
    },
  },
  {
    name: "glintmotion_inspect_media",
    description: [
      "Understand a media file before using it: probe (codec, size, duration, fps, alpha, audio layout),",
      "loudness (integrated LUFS, range, true peak), waveform (image of the audio), filmstrip (image of",
      "8 frames across a video). For beats run glintmotion_cli ['beats','--json']; for words,",
      "['transcribe', file, '--json'].",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Project-relative path, or an absolute path on this Mac.",
        },
        views: { type: "array", items: { type: "string", enum: MEDIA_VIEWS }, default: ["probe"] },
      },
      required: ["path"],
    },
  },
  {
    name: "glintmotion_import_media",
    description: [
      "Download a generated video, image or audio file (the https result URL a generator such as Higgsfield",
      `returns) into the project, under ${IMPORT_DIR}/. Returns its project-relative path: then`,
      "glintmotion_inspect_media, and glintmotion_fit_video to place a clip in a scene's <video>.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "https URL of the file." },
        name: {
          type: "string",
          description: "File name without extension, e.g. 'shot-03'. Default: from the URL.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "glintmotion_color_match",
    description: [
      "Give a clip the colors of another shot (a generated clip next to app footage, two cameras): measures both",
      `files, writes a matching 3D LUT under ${GRADES_DIR}/ and, with \`video\`, grades that <video id> with it`,
      "(data-color-grading, live in the preview and the render; the file itself is not re-encoded). Two short engine",
      "renders correct what the export does to graded colors and measure the result (about 7 s). The report gives",
      "the Oklab means and spreads of source and reference, and `exported`: the graded source and the reference as",
      "the export shows them. `bounded: true` means the shots differ in content more than in grade: look at a frame",
      "before keeping it, or lower intensity. Call inside a glintmotion_session, then look at a frame of both shots.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Project-relative path of the clip to correct." },
        reference: {
          type: "string",
          description: "Project-relative path of the clip or image whose look to match.",
        },
        video: {
          type: "string",
          description: "id of the <video> or <img> that plays source. Omit to only write the LUT.",
        },
        composition: {
          type: "string",
          description: "Project-relative composition file. Default index.html.",
        },
        intensity: {
          type: "number",
          minimum: 0,
          maximum: 1,
          default: 1,
          description: "How much of the match to apply.",
        },
      },
      required: ["source", "reference"],
    },
  },
  {
    name: "glintmotion_fit_video",
    description: [
      "Put a video file into a scene's <video id>: encoded to that element's data-duration (the last frame is",
      "held when the file is shorter, the end is cut when it is longer), at the previous take's size when the",
      "framing matches, constant frame rate, no audio. Saved at `output`, else next to the previous take (else",
      "assets/rec/); the element's src and the default of its data-var-src variable then point at it, unless rewire",
      "is false (the result then gives the renderVariables that select the file). Call inside a glintmotion_session.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "Project-relative path, or an absolute path on this Mac.",
        },
        ...TAKE_FIT_PROPERTIES,
      },
      required: ["source", "video"],
    },
  },
  {
    name: "glintmotion_simulator_take",
    description: [
      "Film the iOS Simulator for a scene. start records the booted simulator (udid when several are booted)",
      "and returns once recording has begun; drive the app (sim-mirror or another tool); stop ends the take.",
      "With `video`, stop fits the take into that <video id> like glintmotion_fit_video. Without it, the take is",
      "saved under assets/rec/ at its real length: simctl writes no frame while the screen is still, so the last",
      `frame is held up to the moment of stop. cancel drops the take. A take stops itself after ${MAX_TAKE_SECONDS} s.`,
      "start with `locale` films in another language: the simulator's language is switched, `app` is relaunched in",
      "it, and stop or cancel put the language back and relaunch the app again.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: TAKE_ACTIONS },
        udid: {
          type: "string",
          description: "For start: the simulator to film. Default: the only booted one.",
        },
        locale: {
          type: "string",
          description: "For start: the language to film in, e.g. en-US or fr_FR.",
        },
        app: {
          type: "string",
          description:
            "For start: bundle id relaunched before recording (in `locale` when given), e.g. com.example.app.",
        },
        settle: {
          type: "number",
          minimum: 0,
          maximum: 30,
          default: 3,
          description:
            "For start with app: seconds the relaunched app gets before recording starts.",
        },
        ...TAKE_FIT_PROPERTIES,
      },
      required: ["action"],
    },
  },
  {
    name: "glintmotion_reference",
    description: [
      "Remake the structure of a reference edit (an ad or a viral video on this Mac) with your own footage.",
      "analyze: its cuts, shot lengths, motion and colour of each shot, the music's bpm and beats, and an image",
      "of every shot (or 24 spread across it) so you can see what each one shows.",
      'build: the same, then a new project cut exactly like the reference: one <video id="shot-NN"> per shot',
      "on one track, each holding a solid-colour placeholder, and reference/analysis.json. Only these numbers",
      "and the shot image are kept, never the reference's footage or sound.",
      "snap: in the open project, move each cut onto the nearest beat of its music track (call inside a",
      "glintmotion_session, after the music is placed). Then fill each shot with glintmotion_fit_video or",
      "glintmotion_simulator_take stop, passing video and name both set to the shot id.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: REFERENCE_ACTIONS },
        source: {
          type: "string",
          description: "For analyze and build: absolute path of the reference video.",
        },
        sensitivity: {
          type: "string",
          enum: ["low", "normal", "high"],
          default: "normal",
          description: "For analyze and build: high finds subtler cuts, low only hard ones.",
        },
        name: { type: "string", description: "For build: project folder name." },
        resolution: {
          type: "string",
          enum: Object.keys(RESOLUTION_SIZES),
          description:
            "For build: the format of the new project. Default: the closest to the reference.",
        },
        duration: {
          type: "number",
          minimum: 1,
          maximum: 600,
          description:
            "For build: total length in seconds; every cut is scaled in proportion. Default: the reference's.",
        },
        parent: {
          type: "string",
          description: "For build: absolute folder to create it in. Default ~/Movies/Glintmotion.",
        },
        open: { type: "boolean", default: true, description: "For build." },
        tolerance: {
          type: "number",
          minimum: 0.01,
          maximum: 0.5,
          default: 0.15,
          description: "For snap: the furthest a cut may move to reach a beat (s).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "glintmotion_generate_music",
    description: [
      "Compose an instrumental music bed with ElevenLabs (key set by the user in the Music panel),",
      "levelled to -16 LUFS with a fade-out, saved under assets/music/ and placed on the timeline.",
      "Takes 20 s to 2 min.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Style, mood, tempo, instruments." },
        seconds: {
          type: "number",
          minimum: 3,
          maximum: 600,
          description: "Usually the video's duration.",
        },
        start: { type: "number", minimum: 0, default: 0 },
        track: {
          type: "integer",
          minimum: 0,
          description: "Default: a new track below the others.",
        },
        place: { type: "boolean", default: true, description: "false = only save the file." },
      },
      required: ["prompt", "seconds"],
    },
  },
  {
    name: "glintmotion_render",
    description: [
      "Export the open project with the Glintmotion engine, as a background job.",
      `Waits up to wait_seconds (default ${RENDER_WAIT_S}) and returns the output path if it finished,`,
      "otherwise the job id and progress: then call glintmotion_render_status. One render at a time.",
      "`variables` fills the composition's data-composition-variables; `batch` renders one file per row;",
      `\`series: true\` renders the project's ${SERIES_FILE}, one file per version named after its \`name\`.`,
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["mp4", "webm", "mov", "gif"], default: "mp4" },
        quality: { type: "string", enum: ["draft", "looks", "delivery"], default: "looks" },
        fps: { type: "number", minimum: 1, maximum: 240 },
        resolution: {
          type: "string",
          enum: ["landscape", "portrait", "square", "landscape-4k", "portrait-4k", "square-4k"],
        },
        composition: {
          type: "string",
          description: "Project-relative composition file. Default index.html.",
        },
        from: { type: "number", minimum: 0, description: "Start time in seconds." },
        to: { type: "number", minimum: 0, description: "End time in seconds." },
        variables: { type: "object", description: "Variable values for this render." },
        batch: {
          type: "array",
          items: { type: "object" },
          description: "Variable rows; outputs land in renders/<project>_<stamp>/<index>.<format>.",
        },
        series: { type: "boolean", description: `Render ${SERIES_FILE} instead of \`batch\`.` },
        wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_S },
      },
    },
  },
  {
    name: "glintmotion_render_status",
    description:
      "Progress of a render job (status, %, stage, output). Waits up to wait_seconds for it to finish. Without `job`, lists recent jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job: { type: "string" },
        wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_S, default: 0 },
      },
    },
  },
  {
    name: "glintmotion_render_cancel",
    description: "Stop a running render job.",
    inputSchema: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
  },
  {
    name: "glintmotion_deliver",
    description: [
      "Make a social-ready copy of a finished render: framed to the preset (padding in `color`), HEVC,",
      "audio mixed to -14 LUFS. Returns the new file's path in renders/.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        render: {
          type: "string",
          description: "A file in the project's renders/ folder (name or path).",
        },
        preset: { type: "string", enum: Object.keys(DELIVERY_PRESETS) },
        color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", default: "#000000" },
      },
      required: ["render", "preset"],
    },
  },
  {
    name: "glintmotion_upload",
    description: [
      "Send a file from the project's renders/ or snapshots/ folder to a signed upload URL, e.g. the",
      "upload URL a publishing service's MCP hands out, then give that service the media URL it returns.",
      "Only Supabase Storage signed upload URLs are accepted; MP4, MOV or JPEG up to 50 MB.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "A file name or path inside renders/ or snapshots/." },
        upload_url: {
          type: "string",
          description: "https URL containing /storage/v1/object/upload/sign/.",
        },
      },
      required: ["file", "upload_url"],
    },
  },
  {
    name: "glintmotion_list_templates",
    description: [
      "The projects the person marked as templates, with size, duration and the variables each declares",
      "(id, type, label, default, options). A template with variables can become a series.",
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "glintmotion_create_series",
    description: [
      "Make a series from a template that declares variables: a copy of the template whose",
      `${SERIES_FILE} holds one row of variable values per version, opened in the studio. The design stays`,
      "the template's; only the variables change. Then glintmotion_series_sheet, glintmotion_check with",
      "each row's variables, and glintmotion_render with series: true.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        template: {
          type: "string",
          description: "A template's path or folder name from glintmotion_list_templates.",
        },
        rows: {
          type: "array",
          minItems: 1,
          maxItems: MAX_SERIES,
          items: { type: "object" },
          description:
            "One object per version: a short unique `name` (it names the exported file) plus only the variables that change. Empty text variables keep the template's text.",
        },
        name: { type: "string", description: "Project folder name. Default '<template> série'." },
        open: { type: "boolean", default: true },
      },
      required: ["template", "rows"],
    },
  },
  {
    name: "glintmotion_series_sheet",
    description: [
      `One image comparing every version of the open series project (${SERIES_FILE}) at the same times: one row`,
      "per version, one column per time. Also lists `repeated`: lines of copy shown in several versions but",
      "not all, which usually means two versions say the same thing. Saved under snapshots/.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        at: {
          type: "array",
          minItems: 1,
          maxItems: MAX_SERIES_TIMES,
          items: { type: "number", minimum: 0 },
          description: "Times (s) when the texts that vary are on screen.",
        },
      },
      required: ["at"],
    },
  },
  {
    name: "glintmotion_cli",
    description: [
      "Run a Glintmotion engine command in the open project (or `dir`) and return its output, parsed when",
      "it is JSON. Pass --json where the command supports it. Useful: timeline --json, timeline move/trim/split,",
      "keyframes --json, beats --json, transcribe <file> --json, tts, snapshot --at 1,2.5, compositions,",
      "catalog --query, add <block>, lint, layout, inspect, normalize-audio, doctor --json.",
      `Allowed commands: ${CLI_COMMANDS.join(", ")}. Run '<command> --help' for flags.`,
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "e.g. ['timeline','--json']",
        },
        dir: {
          type: "string",
          description: "Absolute folder to run in. Default: the open project.",
        },
        timeout_seconds: {
          type: "number",
          minimum: 1,
          maximum: CLI_MAX_TIMEOUT_S,
          default: CLI_TIMEOUT_S,
        },
      },
      required: ["args"],
    },
  },
  {
    name: "glintmotion_effects",
    description: [
      "Search every ready-made effect, transition, character, title, chart, map and scene in one place: the app's own",
      "library (offline), the Glintmotion Effects catalog and the engine's catalog (about 450 blocks and components).",
      "Search in English; every word of the query must match. Without query nor tag it lists the first items and the",
      "total per source. 'element-effects' puts 66 effects and colour grades on any element.",
      "With `name`, returns everything about one item of the app's library: how to use it and every setting.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "One library item, e.g. element-effects." },
        query: {
          type: "string",
          description: "e.g. 'cube', 'page curl', 'glitch', 'character walk', 'bar chart'.",
        },
        tag: { type: "string", description: "e.g. 'transition', '3d', 'wipe'." },
        source: {
          type: "string",
          enum: EFFECT_SOURCES,
          description: "Only this source. Default: all.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 40 },
      },
    },
  },
  {
    name: "glintmotion_add_effect",
    description: [
      "Install an item found by glintmotion_effects into the open project (or `dir`), with the items it depends on.",
      "Returns the files written and, for the app's library, the script tags to add and an example.",
      "The project's hyperframes.json keeps its own catalog.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "An item name from glintmotion_effects, e.g. gl-cube.",
        },
        source: {
          type: "string",
          enum: EFFECT_SOURCES,
          description: "Where it comes from, when two sources use the name.",
        },
        dir: { type: "string", description: "Absolute project folder. Default: the open project." },
      },
      required: ["name"],
    },
  },
  {
    name: "glintmotion_import",
    description: [
      "Bring in work made elsewhere, by what `source` is:",
      "an editor's timeline (.otio from DaVinci Resolve, Premiere, Final Cut or Avid, or a hyperframes-timeline/1 JSON)",
      "becomes a new editable project with its clips, trims, speeds and crossfades;",
      "a Lottie .json becomes a timed scene of the open project; a Remotion project folder becomes a new project of the",
      "right size and length with its assets, plus what to translate (the remotion-to-hyperframes skill does it).",
      "The result lists all that was left out or approximated. For Figma, use glintmotion_cli ['figma', …].",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Absolute path of the file or folder." },
        name: {
          type: "string",
          description: "Name of the new project. Default: the source's name.",
        },
        parent: {
          type: "string",
          description: "Absolute folder for the new project. Default ~/Movies/Glintmotion.",
        },
        composition: {
          type: "string",
          description: "Remotion: the id of the composition. Default: the first.",
        },
        at: {
          type: "number",
          minimum: 0,
          default: 0,
          description: "Lottie: when it starts, in seconds.",
        },
        duration: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Lottie: how long it shows. Default: its own length.",
        },
        loop: {
          type: "boolean",
          default: false,
          description: "Lottie: start again until the end.",
        },
        open: { type: "boolean", default: true },
      },
      required: ["source"],
    },
  },
  {
    name: "glintmotion_add_font",
    description: [
      "Download a Google Fonts family into the open project's assets/fonts, so that the studio and the exports draw it",
      "offline. Returns the stylesheet link to add to the composition's <head> and the font-family to use.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        family: {
          type: "string",
          description: "The exact name on fonts.google.com, e.g. Cormorant Garamond.",
        },
        weights: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 1000 },
          default: [400, 700],
        },
        italic: { type: "boolean", default: false },
        subsets: {
          type: "array",
          items: { type: "string" },
          default: DEFAULT_SUBSETS,
          description: "e.g. cyrillic, greek, vietnamese.",
        },
      },
      required: ["family"],
    },
  },
];

export const MCP_INSTRUCTIONS = [
  "Glintmotion edits motion-design videos written as HTML (HyperFrames compositions) in the Glintmotion desktop app, while the person watches the studio.",
  "Loop that works:",
  "1. glintmotion_current_project (or glintmotion_open_project / glintmotion_create_project).",
  "2. glintmotion_session begin with a label, so the person can undo your whole turn in one step.",
  "3. Look: studio_look for the structure, glintmotion_contact_sheet for the whole video, studio_frame for one instant.",
  "4. Edit with the studio_* tools (timeline, text, style, animation) or by editing the project files; the studio reloads.",
  "5. Verify: glintmotion_check (fix: true applies the findings marked fixable), glintmotion_motion_check when text moves, then a contact sheet. Fix what they show before going on.",
  "6. glintmotion_session end.",
  "7. Export: glintmotion_render (background job; poll glintmotion_render_status), then glintmotion_deliver for a Reel or Post file.",
  "8. Publish: ask the publishing service's MCP for a signed upload URL, glintmotion_upload to it, then give the service the returned media URL.",
  "Series (several versions of one design): glintmotion_list_templates, glintmotion_create_series with one row of variables per version, glintmotion_series_sheet (rewrite the lines it reports as repeated), glintmotion_check with each row's variables, then glintmotion_render with series: true.",
  "Text in motion: follow the motion-quality skill (moderate eases on y, scale from the baseline, no will-change on scaled text), then glintmotion_motion_check.",
  "Media: glintmotion_inspect_media before placing a file; glintmotion_generate_music for a bed.",
  "Generated footage (Higgsfield or another generator's MCP): generate, glintmotion_import_media with the result URL, then glintmotion_fit_video into the scene, and glintmotion_color_match it to the shots around it.",
  "Remake a reference edit: glintmotion_reference analyze (look at the shot image), build, glintmotion_generate_music at the reference's bpm for the whole duration, glintmotion_reference snap inside a session, then fill each shot-NN with app footage (glintmotion_fit_video or glintmotion_simulator_take, video and name = the shot id), then check and a contact sheet.",
  "App footage: glintmotion_simulator_take start, drive the simulator, then stop with the scene's `video` id; glintmotion_fit_video does the same for a file already recorded. Another language: start with locale and app, stop with output and rewire false.",
  "Effects: glintmotion_effects searches everything ready-made (the app's library, the Glintmotion shader transitions such as gl-cube, the engine's 450 blocks and components), glintmotion_add_effect installs one. Look there before building a named visual by hand. A gl- transition loads lib/glintmotion/hyper-shader.js in place of the HyperShader CDN script, plus its own file.",
  "Any element takes effects and colour grades: install element-effects, then set data-glint-effects on it. Footage also has the engine's grades: glintmotion_cli ['media-treatment', '--help'].",
  "Ready scenes: glintmotion_create_project with a template, then glintmotion_session set with the new values. The same 'set' changes a picture, amounts and texts of any project together, in one undoable step.",
  "Fonts and sounds: glintmotion_add_font for any Google font; glintmotion_cli ['media-use', 'resolve', '--type', 'sfx', '--intent', 'soft whoosh', '--project', '.'] for a sound effect.",
  "Work from elsewhere: glintmotion_import takes an OTIO timeline, a Lottie file or a Remotion project; glintmotion_cli ['figma', …] takes Figma.",
  "Other engine commands (timeline, keyframes, beats, transcribe, tts, catalog, add…) go through glintmotion_cli.",
].join("\n");

/**
 * @param {{
 *   projectDir: () => string,
 *   projectInfo: () => { duration: number | null } | null,
 *   runEngine: (args: string[], cwd: string) => import("node:child_process").ChildProcess,
 *   studioCall: (name: string, args: object) => Promise<any>,
 *   studioUrl: () => string | null,
 *   motionProbe: (request: { from?: number, to?: number, maxTweens: number }) => Promise<object>,
 *   generateMusic: (request: { prompt: string, seconds: number }) => Promise<string>,
 *   deliver: (request: { filename: string, preset: string, color: string }) => Promise<string>,
 *   createProject: (request: { name: string, parent: string, resolution: string }) => Promise<string>,
 *   openProject: (dir: string) => Promise<void>,
 *   defaultParent: string,
 *   effectsCacheFile?: string,
 *   fetch?: typeof fetch,
 *   listTemplates: () => object[],
 *   createSeries: (request: { template: string, rows: unknown, name?: string }) => { dir: string, unknown: string[] },
 *   renders: ReturnType<typeof import("./render-jobs.mjs").createRenderJobs>,
 * }} app
 */
export function createAgentTools(app) {
  function runCaptured(args, cwd, timeoutSeconds) {
    return new Promise((resolve) => {
      const child = app.runEngine(args, cwd);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const done = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutSeconds * 1000);
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", (error) => {
        stderr += error.message;
        done(null);
      });
      child.on("exit", (code) => done(code));
    });
  }

  function folder(dir) {
    if (dir === undefined) return app.projectDir();
    const path = String(dir);
    if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) {
      throw new Error("dir must be an absolute path to an existing folder.");
    }
    return path;
  }

  function mediaFile(path) {
    const value = String(path ?? "");
    if (!value) throw new Error("path is required.");
    const file = isAbsolute(value) ? value : join(app.projectDir(), normalize(value));
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`No file at ${value}.`);
    return file;
  }

  async function cli({ args, dir, timeout_seconds }) {
    if (
      !Array.isArray(args) ||
      args.length === 0 ||
      !args.every((arg) => typeof arg === "string")
    ) {
      return failure("args must be a non-empty array of strings, e.g. ['timeline','--json'].");
    }
    if (!CLI_COMMANDS.includes(args[0])) {
      return failure(
        `'${args[0]}' is not available here. Allowed: ${CLI_COMMANDS.join(", ")}. Render with glintmotion_render.`,
      );
    }
    const timeout = clampNumber(timeout_seconds, 1, CLI_MAX_TIMEOUT_S, CLI_TIMEOUT_S);
    const run = await runCaptured(args, folder(dir), timeout);
    const json = parseJson(run.stdout);
    const reply = text({
      exitCode: run.code,
      ...(run.timedOut && { timedOut: `stopped after ${timeout} s` }),
      ...(json ? { json } : { stdout: tail(run.stdout, OUTPUT_TAIL) }),
      ...(run.stderr.trim() && { stderr: tail(run.stderr, 4000) }),
    });
    return run.code === 0 ? reply : { ...reply, isError: true };
  }

  async function probeFacts(file) {
    const { streams } = summarizeProbe(basename(file), await probeMedia(file));
    const video = streams.find((stream) => stream.type === "video");
    return {
      hasAudio: streams.some((stream) => stream.type === "audio"),
      width: video?.width,
      height: video?.height,
    };
  }

  let engineCatalog = null;
  /** The engine's own catalog, asked once while the app runs. */
  async function loadEngineCatalog() {
    if (engineCatalog) return engineCatalog;
    const run = await runCaptured(["catalog", "--json"], tmpdir(), CLI_TIMEOUT_S);
    const items = parseJson(run.stdout);
    if (run.code !== 0 || !Array.isArray(items))
      throw new Error(`The engine's catalog did not answer. ${tail(run.stderr, 400)}`);
    engineCatalog = items.map(({ preview: _preview, ...item }) => item);
    return engineCatalog;
  }

  const EFFECT_LOADERS = {
    library: async () => ({ items: loadLibrary() }),
    glintmotion: () =>
      loadEffectsCatalog({ cacheFile: app.effectsCacheFile, fetchImpl: app.fetch }),
    hyperframes: async () => ({ items: await loadEngineCatalog() }),
  };

  /** Every requested source, the ones that do not answer being reported rather than hidden. */
  async function loadEffects(sources) {
    const loaded = await Promise.allSettled(sources.map((source) => EFFECT_LOADERS[source]()));
    const items = [];
    const warnings = [];
    loaded.forEach((outcome, index) => {
      const source = sources[index];
      if (outcome.status === "rejected") {
        warnings.push(`${source}: ${outcome.reason.message}`);
        return;
      }
      if (outcome.value.warning)
        warnings.push(`${source}: offline copy used, ${outcome.value.warning}`);
      for (const item of outcome.value.items) items.push({ ...item, source });
    });
    return { items, warnings };
  }

  async function effects({ name, query, tag, source, limit }) {
    if (name !== undefined) {
      const item = findLibraryItem(name);
      return item
        ? text({ ...item, ...libraryDetails(item) })
        : failure(`${name} is not in the app's library. Search it with query.`);
    }
    const { items, warnings } = await loadEffects(source ? [source] : EFFECT_SOURCES);
    if (items.length === 0 && warnings.length) return failure(warnings.join(" "));
    const found = searchEffects(items, { query, tag, limit: clampNumber(limit, 1, 200, 40) });
    const available = {};
    for (const item of items) available[item.source] = (available[item.source] ?? 0) + 1;
    return text({ available, ...(warnings.length && { warnings }), ...found });
  }

  async function addEffect({ name, source, dir }) {
    const target = folder(dir);
    const origin = source ?? (await sourceOf(name));
    if (origin === "library") return text(installComponent(name, target));
    const run = await runCaptured(addEffectArgs(name, origin), target, CLI_TIMEOUT_S);
    const json = parseJson(run.stdout);
    const reply = text({
      exitCode: run.code,
      source: origin,
      ...(json ? { json } : { stdout: tail(run.stdout, OUTPUT_TAIL) }),
      ...(run.stderr.trim() && { stderr: tail(run.stderr, 4000) }),
    });
    return run.code === 0 ? reply : { ...reply, isError: true };
  }

  async function sourceOf(name) {
    if (findLibraryItem(name)) return "library";
    const { items } = await loadEffects(["glintmotion"]);
    return items.some((item) => item.name === name) ? "glintmotion" : "hyperframes";
  }

  async function importWork({ source, name, parent, composition, at, duration, loop, open }) {
    const path = String(source ?? "");
    if (!isAbsolute(path) || !existsSync(path))
      return failure("source must be the absolute path of an existing file or folder.");
    const kind = importKind(path);
    if (!kind)
      return failure(
        "This is neither an OTIO timeline, a Lottie animation nor a Remotion project.",
      );
    if (kind === "lottie") {
      return text({
        kind,
        ...importLottie({ file: path, projectDir: app.projectDir(), at, duration, loop }),
      });
    }
    const folderOf = parent === undefined ? app.defaultParent : String(parent);
    if (!isAbsolute(folderOf)) return failure("parent must be an absolute path.");
    const title = String(name ?? basename(path, extname(path))).trim();
    const dir = await app.createProject({ name: title, parent: folderOf, resolution: "landscape" });
    let imported;
    try {
      imported =
        kind === "timeline"
          ? await importTimeline({ file: path, projectDir: dir, probe: probeFacts })
          : prepareRemotionImport({ dir: path, projectDir: dir, composition });
    } catch (error) {
      // This folder was made a moment ago for this import alone.
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    if (open !== false) await app.openProject(dir);
    return text({ kind, project: dir, ...imported });
  }

  async function addFont({ family, weights, italic, subsets }) {
    return text(
      await addGoogleFont({
        family,
        weights,
        italic,
        subsets,
        projectDir: app.projectDir(),
        fetchImpl: app.fetch,
      }),
    );
  }

  async function check({ strict, at, fix, variables }) {
    const dir = app.projectDir();
    const args = ["check", dir, "--json"];
    if (strict) args.push("--strict");
    if (fix) args.push("--fix");
    if (variables !== undefined) {
      if (typeof variables !== "object" || variables === null || Array.isArray(variables)) {
        return failure("variables must be an object of variable values.");
      }
      args.push("--variables", JSON.stringify(variables));
    }
    if (Array.isArray(at) && at.length)
      args.push("--at", at.map(Number).filter(Number.isFinite).join(","));
    const run = await runCaptured(args, dir, 300);
    const report = parseJson(run.stdout);
    if (!report)
      return failure(`check produced no report (code ${run.code}). ${tail(run.stderr, 1500)}`);
    return text(report);
  }

  async function motionCheck({ from, to, max_tweens }) {
    const report = await app.motionProbe({
      from: clampNumber(from, 0, Number.MAX_SAFE_INTEGER, 0),
      to: clampNumber(to, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
      maxTweens: clampNumber(max_tweens, 1, MAX_MOTION_TWEENS, MOTION_TWEENS),
    });
    return text(report);
  }

  async function fetchFrames(base, times, work) {
    for (let index = 0; index < times.length; index += FRAME_FETCH_PARALLEL) {
      const slice = times.slice(index, index + FRAME_FETCH_PARALLEL);
      await Promise.all(
        slice.map(async (time, offset) => {
          const url = new URL(base);
          url.searchParams.set("t", time.toFixed(3));
          const response = await fetch(url);
          if (!response.ok)
            throw new Error(`The frame at ${time} s failed to render (${response.status}).`);
          const file = join(work, `f_${String(index + offset).padStart(3, "0")}.png`);
          writeFileSync(file, Buffer.from(await response.arrayBuffer()));
        }),
      );
    }
  }

  function sheetTimes({ times, count }) {
    if (Array.isArray(times) && times.length) {
      const picked = times.map(Number).filter((time) => Number.isFinite(time) && time >= 0);
      if (picked.length !== times.length)
        throw new Error("times must be non-negative numbers of seconds.");
      return picked.slice(0, MAX_SHEET_FRAMES);
    }
    const duration = app.projectInfo()?.duration;
    if (!duration) throw new Error("The project has no data-duration; pass `times` explicitly.");
    const frames = Math.round(clampNumber(count, 1, MAX_SHEET_FRAMES, 8));
    return Array.from(
      { length: frames },
      (_, i) => Math.round(((i + 0.5) * duration * 1000) / frames) / 1000,
    );
  }

  async function contactSheet(input) {
    const dir = app.projectDir();
    const times = sheetTimes(input);
    const frame = await app.studioCall("studio_frame", {});
    if (!frame?.ok) {
      return failure(
        frame?.reason
          ? `The studio could not capture a frame: ${frame.reason}`
          : "The studio is still loading.",
      );
    }
    const base = new URL(frame.url, app.studioUrl() ?? undefined);
    const columns = Math.round(clampNumber(input.columns, 1, 8, Math.min(4, times.length)));
    const rows = Math.ceil(times.length / columns);
    const width = Math.round(clampNumber(input.width, 120, 960, 360));
    const work = mkdtempSync(join(tmpdir(), "glintmotion-sheet-"));
    try {
      await fetchFrames(base, times, work);
      mkdirSync(join(dir, "snapshots"), { recursive: true });
      const output = join(dir, "snapshots", `contact_${stamp()}.jpg`);
      const { code, stderr } = await runFfmpeg([
        "-y",
        "-framerate",
        "1",
        "-i",
        join(work, "f_%03d.png"),
        "-vf",
        `scale=${width}:-2,tile=${columns}x${rows}:padding=8:margin=8:color=0x101010`,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        output,
      ]);
      if (code !== 0)
        return failure(`The contact sheet could not be assembled. ${tail(stderr, 600)}`);
      return {
        content: [
          { type: "text", text: JSON.stringify({ output, columns, rows, times }) },
          image(readFileSync(output), "image/jpeg"),
        ],
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  async function mediaImage(args, extension) {
    const work = mkdtempSync(join(tmpdir(), "glintmotion-media-"));
    const output = join(work, `view.${extension}`);
    try {
      const { code, stderr } = await runFfmpeg([...args, output]);
      if (code !== 0) throw new Error(tail(stderr, 400));
      return image(readFileSync(output), extension === "png" ? "image/png" : "image/jpeg");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  async function inspectMedia({ path, views }) {
    const wanted = Array.isArray(views) && views.length ? views : ["probe"];
    const unknown = wanted.filter((view) => !MEDIA_VIEWS.includes(view));
    if (unknown.length)
      return failure(`Unknown view ${unknown.join(", ")}. Use ${MEDIA_VIEWS.join(", ")}.`);
    const file = mediaFile(path);
    const summary = summarizeProbe(path, await probeMedia(file));
    const hasAudio = summary.streams.some((stream) => stream.type === "audio");
    const video = summary.streams.find((stream) => stream.type === "video");
    const notes = [];
    const images = [];
    if (wanted.includes("loudness")) {
      if (!hasAudio) notes.push("loudness: no audio stream");
      else {
        const run = await runFfmpeg([
          "-nostats",
          "-i",
          file,
          "-map",
          "0:a:0",
          "-af",
          "ebur128=peak=true:framelog=quiet",
          "-f",
          "null",
          "-",
        ]);
        summary.loudness = loudnessOf(run.stderr);
      }
    }
    if (wanted.includes("waveform")) {
      if (!hasAudio) notes.push("waveform: no audio stream");
      else {
        images.push(
          await mediaImage(
            [
              "-y",
              "-i",
              file,
              "-filter_complex",
              "[0:a:0]aformat=channel_layouts=mono,showwavespic=s=1200x240:colors=0x2dd4bf",
              "-frames:v",
              "1",
            ],
            "png",
          ),
        );
      }
    }
    if (wanted.includes("filmstrip")) {
      const duration = video?.durationSeconds ?? summary.durationSeconds;
      if (!video || !duration) notes.push("filmstrip: no video stream with a duration");
      else {
        images.push(
          await mediaImage(
            [
              "-y",
              "-i",
              file,
              "-vf",
              `fps=${8 / duration},scale=240:-2,tile=8x1:padding=4:color=0x101010`,
              "-frames:v",
              "1",
              "-q:v",
              "4",
            ],
            "jpg",
          ),
        );
      }
    }
    if (notes.length) summary.notes = notes;
    return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }, ...images] };
  }

  function sessionArgs({ action, label, agent, entry, diff }, dir) {
    const who = String(agent ?? "Agent").trim() || "Agent";
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u.test(who))
      throw new Error("agent: letters, digits, spaces, up to 40.");
    const common = ["--dir", dir, "--json"];
    switch (action) {
      case "begin":
        if (!String(label ?? "").trim()) throw new Error("begin needs a label.");
        return ["history", "begin", "--who", who, "--label", String(label).trim(), ...common];
      case "end":
        return ["history", "end", ...common];
      case "undo":
        return ["history", "undo", ...(entry ? [String(entry)] : ["--who", who]), ...common];
      case "changes":
        return ["history", "--since", "mine", "--who", who, ...common];
      case "list":
        return ["history", "--limit", "20", ...common];
      case "show":
        if (!entry) throw new Error("show needs an entry id from list.");
        return ["history", "show", String(entry), ...(diff ? ["--diff"] : []), ...common];
      default:
        throw new Error(`action is one of ${SESSION_ACTIONS.join(", ")}.`);
    }
  }

  /** Projects whose turn was opened with `begin`: starting another would close it. */
  const openTurns = new Set();

  /** Changes variables as one history entry, inside the open turn when there is one. */
  async function setProjectVariables({ variables, label, agent }, dir) {
    if (variables === undefined) return text({ variables: readVariables(dir) });
    // Checked before the history is touched: a refusal leaves no trace.
    const problems = checkVariableValues(dir, variables);
    if (problems.length) return failure(`Nothing was changed. ${problems.join("; ")}.`);
    if (openTurns.has(dir))
      return text({ ...setVariables(dir, variables), history: "part of the open turn" });
    const turn = label ?? `Set ${Object.keys(variables).join(", ")}`;
    const begun = await runCaptured(
      sessionArgs({ action: "begin", label: turn, agent }, dir),
      dir,
      60,
    );
    if (begun.code !== 0)
      return failure(
        `Nothing was changed: the history could not start an entry. ${tail(begun.stderr || begun.stdout, 500)}`,
      );
    let result;
    let ended;
    try {
      result = setVariables(dir, variables);
    } finally {
      ended = await runCaptured(sessionArgs({ action: "end" }, dir), dir, 60);
    }
    const history = parseJson(ended.stdout) ?? tail(ended.stderr, 500);
    return ended.code === 0
      ? text({ ...result, history })
      : { ...text({ ...result, historyFailed: history }), isError: true };
  }

  async function session(input) {
    const dir = app.projectDir();
    if (input.action === "set") return setProjectVariables(input, dir);
    const run = await runCaptured(sessionArgs(input, dir), dir, 60);
    const json = parseJson(run.stdout);
    if (run.code === 0 && input.action === "begin") openTurns.add(dir);
    // Undo closes the caller's own turn before it goes back.
    if (run.code === 0 && ["end", "undo"].includes(input.action)) openTurns.delete(dir);
    if (!json)
      return failure(
        tail(run.stderr.trim() || run.stdout.trim() || `history exited with ${run.code}`, 2000),
      );
    return run.code === 0 ? text(json) : { ...text(json), isError: true };
  }

  function fitOptions({ video, composition, name, output, rewire, from, fps }) {
    return {
      projectDir: app.projectDir(),
      video,
      composition: composition ?? "index.html",
      name,
      output: output ? String(output) : undefined,
      rewire: rewire !== false,
      from: clampNumber(from, 0, 3600, 0),
      fps: clampNumber(fps, 1, 120, DEFAULT_FPS),
    };
  }

  async function fitVideo(input) {
    if (!input.source || !input.video) return failure("source and video are required.");
    return text(await fitVideoIntoScene({ ...fitOptions(input), source: String(input.source) }));
  }

  async function simulatorTake(input) {
    switch (input.action) {
      case "start":
        return text({
          recording: true,
          ...(await startSimulatorTake({
            udid: input.udid,
            locale: input.locale,
            app: input.app,
            settle: input.settle,
          })),
          next: "Drive the simulator now, then call glintmotion_simulator_take with action 'stop'.",
        });
      case "stop": {
        const options = fitOptions(input);
        const take = await stopSimulatorTake();
        try {
          const saved = input.video
            ? await fitVideoIntoScene({
                ...options,
                source: take.file,
                fallbackName: `take-${stamp()}`,
              })
            : await saveTake({ ...options, source: take.file, seconds: take.seconds });
          return text({
            ...saved,
            device: take.device,
            recordedSeconds: take.seconds,
            ...(take.autoStopped && { autoStopped: `stopped at ${MAX_TAKE_SECONDS} s` }),
            ...(take.restored && { restored: take.restored }),
          });
        } finally {
          rmSync(take.work, { recursive: true, force: true });
        }
      }
      case "cancel":
        return text({ cancelled: cancelSimulatorTake() });
      default:
        return failure(`action is one of ${TAKE_ACTIONS.join(", ")}.`);
    }
  }

  const runBeats = (dir) => runCaptured(["beats", "--json"], dir, CLI_TIMEOUT_S);

  function referenceFile(source) {
    const value = String(source ?? "");
    if (!isAbsolute(value))
      throw new Error("source must be the absolute path of the reference video.");
    if (!existsSync(value) || !statSync(value).isFile()) throw new Error(`No file at ${value}.`);
    return value;
  }

  function shotList(shots) {
    return shots.map(({ id, start, duration, motion, color }) => ({
      id,
      start,
      duration,
      motion,
      color,
    }));
  }

  async function referenceAnalysis({ source, sensitivity }, work) {
    const sheet = join(work, "shots.jpg");
    const analysis = await analyzeReference({
      file: referenceFile(source),
      sheet,
      sensitivity: sensitivity ?? "normal",
      runBeats,
    });
    return { analysis, sheet };
  }

  async function reference(input) {
    if (input.action === "snap") return snapReference(input);
    if (input.action !== "analyze" && input.action !== "build") {
      return failure(`action is one of ${REFERENCE_ACTIONS.join(", ")}.`);
    }
    const work = mkdtempSync(join(tmpdir(), "glintmotion-reference-sheet-"));
    try {
      const { analysis, sheet } = await referenceAnalysis(input, work);
      if (input.action === "analyze") {
        return {
          content: [
            { type: "text", text: JSON.stringify(analysis, null, 2) },
            image(readFileSync(sheet), "image/jpeg"),
          ],
        };
      }

      const resolution = input.resolution ?? analysis.resolution;
      if (!RESOLUTION_SIZES[resolution])
        return failure(`resolution is one of ${Object.keys(RESOLUTION_SIZES).join(", ")}.`);
      const duration =
        input.duration === undefined
          ? undefined
          : clampNumber(input.duration, 1, 600, analysis.durationSeconds);
      const parent = input.parent === undefined ? app.defaultParent : String(input.parent);
      if (!isAbsolute(parent)) return failure("parent must be an absolute path.");
      if (!String(input.name ?? "").trim()) return failure("build needs a project name.");
      const dir = await app.createProject({ name: input.name, parent, resolution });
      const built = await writeReferenceProject({
        dir,
        analysis,
        resolution,
        duration,
        title: String(input.name),
      });
      writeFileSync(join(dir, REFERENCE_DIR, "shots.jpg"), readFileSync(sheet));
      if (input.open !== false) await app.openProject(dir);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                path: dir,
                opened: input.open !== false,
                resolution,
                durationSeconds: built.durationSeconds,
                bpm: analysis.bpm,
                cutsOnBeat: analysis.cutsOnBeat,
                shots: shotList(built.shots),
                sheetShots: analysis.sheetShots,
                next: [
                  `glintmotion_generate_music for ${built.durationSeconds} s${analysis.bpm ? ` at about ${analysis.bpm} bpm` : ""}.`,
                  "glintmotion_session begin, then glintmotion_reference snap so the cuts land on its beats.",
                  "Fill each shot: glintmotion_fit_video (or glintmotion_simulator_take stop) with video and name set to the shot id.",
                ],
              },
              null,
              2,
            ),
          },
          image(readFileSync(sheet), "image/jpeg"),
        ],
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  async function snapReference({ tolerance }) {
    const dir = app.projectDir();
    const composition = join(dir, "index.html");
    const html = readFileSync(composition, "utf-8");
    const shots = readShots(html);
    if (shots.length < 2)
      return failure(
        "The open project has no shot-NN videos. Make one with glintmotion_reference build.",
      );
    const run = await runBeats(dir);
    const report = parseJson(run.stdout);
    if (run.code !== 0 || typeof report?.file !== "string") {
      return failure(`No beats to snap to: ${tail(run.stderr.trim() || run.stdout.trim(), 800)}`);
    }
    const beatFile = join(dir, normalize(report.file));
    const beats = (JSON.parse(readFileSync(beatFile, "utf-8")).beats ?? [])
      .map((beat) => beat.time)
      .filter(Number.isFinite);
    const snapped = snapCuts(shots, beats, clampNumber(tolerance, 0.01, 0.5, 0.15));
    if (snapped.moved.length) writeFileSync(composition, retimeShots(html, snapped.shots));
    return text({
      bpm: report.bpm ?? null,
      beats: beats.length,
      moved: snapped.moved,
      unchanged: shots.length - 1 - snapped.moved.length,
      shots: snapped.shots.map(({ id, start, duration }) => ({ id, start, duration })),
    });
  }

  async function music({ prompt, seconds, start, track, place }) {
    const path = await app.generateMusic({ prompt, seconds });
    if (place === false) return text({ path });
    const timeline = await app.studioCall("studio_add_media", {
      path,
      start: start ?? 0,
      ...(track !== undefined && { track }),
    });
    return text({ path, timeline: timeline ?? { ok: false, reason: "the studio is not ready" } });
  }

  async function deliver({ render, preset, color }) {
    let filename = String(render ?? "");
    if (isAbsolute(filename)) {
      if (dirname(filename) !== join(app.projectDir(), "renders")) {
        return failure("render must be a file directly inside the project's renders/ folder.");
      }
      filename = basename(filename);
    }
    return text({ output: await app.deliver({ filename, preset, color: color ?? "#000000" }) });
  }

  async function createProject({ name, resolution, parent, template, open }) {
    const folderPath = parent === undefined ? app.defaultParent : String(parent);
    if (!isAbsolute(folderPath)) return failure("parent must be an absolute path.");
    if (template !== undefined && findLibraryItem(template)?.kind !== "scene") {
      const scenes = loadLibrary().filter((item) => item.kind === "scene");
      return failure(
        `No scene named ${template}. Available: ${scenes.map((item) => item.name).join(", ")}.`,
      );
    }
    const dir = await app.createProject({
      name,
      parent: folderPath,
      resolution: resolution ?? "portrait",
    });
    try {
      if (template !== undefined) applyScene(template, dir);
    } catch (error) {
      // This folder was made a moment ago for this project alone.
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    if (open !== false) await app.openProject(dir);
    return text({
      path: dir,
      opened: open !== false,
      ...(template !== undefined && { template, variables: readVariables(dir) }),
    });
  }

  function shareableFile(file) {
    const dir = app.projectDir();
    const value = String(file ?? "");
    const candidates = isAbsolute(value)
      ? [value]
      : [
          join(dir, normalize(value)),
          ...SHARE_FOLDERS.map((folder) => join(dir, folder, basename(value))),
        ];
    const found = candidates.find(
      (path) =>
        SHARE_FOLDERS.some((folder) => dirname(path) === join(dir, folder)) &&
        existsSync(path) &&
        statSync(path).isFile(),
    );
    if (!found) throw new Error(`No file ${value} directly inside renders/ or snapshots/.`);
    return found;
  }

  async function upload({ file, upload_url }) {
    let target;
    try {
      target = new URL(String(upload_url ?? ""));
    } catch {
      return failure("upload_url is not a URL.");
    }
    if (target.protocol !== "https:" || !target.pathname.includes(SIGNED_UPLOAD_PATH)) {
      return failure(
        "Only Supabase Storage signed upload URLs (https, /storage/v1/object/upload/sign/) are accepted.",
      );
    }
    const path = shareableFile(file);
    const contentType = UPLOAD_TYPES[extname(path).toLowerCase()];
    if (!contentType)
      return failure(`Upload MP4, MOV or JPEG files, not ${extname(path) || "this file"}.`);
    const bytes = readFileSync(path);
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      return failure(
        `${basename(path)} is ${Math.round(bytes.byteLength / 1e6)} MB; the limit is 50 MB. Deliver a lighter copy.`,
      );
    }
    const response = await fetch(target, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: bytes,
    });
    if (!response.ok) {
      return failure(
        `The upload was refused (${response.status}). ${tail(await response.text(), 400)}`,
      );
    }
    return text({ uploaded: basename(path), bytes: bytes.byteLength, contentType });
  }

  async function importMedia({ url, name }) {
    let source;
    try {
      source = new URL(String(url ?? ""));
    } catch {
      return failure("url is not a URL.");
    }
    if (source.protocol !== "https:") return failure("Only https URLs are imported.");
    const response = await (app.fetch ?? fetch)(source);
    if (!response.ok || !response.body) return failure(`The download failed (${response.status}).`);
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const fromPath = extname(source.pathname).toLowerCase().replace(".jpeg", ".jpg");
    const extension =
      IMPORT_TYPES[type] ?? (Object.values(IMPORT_TYPES).includes(fromPath) ? fromPath : null);
    if (!extension)
      return failure(`Import video, image or audio files, not ${type || "this file"}.`);
    if (Number(response.headers.get("content-length")) > MAX_IMPORT_BYTES) {
      return failure("The file is over 1 GB.");
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_IMPORT_BYTES) return failure("The file is over 1 GB.");
      chunks.push(chunk);
    }
    const stem =
      String(name ?? "").trim() ||
      basename(source.pathname, extname(source.pathname)) ||
      "generated";
    const safeStem =
      stem
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^[.-]+/, "")
        .slice(0, 80) || "generated";
    const folder = join(app.projectDir(), IMPORT_DIR);
    mkdirSync(folder, { recursive: true });
    let file = `${safeStem}${extension}`;
    for (let n = 2; existsSync(join(folder, file)); n += 1) file = `${safeStem}-${n}${extension}`;
    writeFileSync(join(folder, file), Buffer.concat(chunks));
    return text({ path: `${IMPORT_DIR}/${file}`, bytes });
  }

  async function matchColors({ source, reference, video, composition, intensity }) {
    const sourceFile = mediaFile(source);
    const referenceFile = mediaFile(reference);
    const strength = intensity === undefined ? 1 : Number(intensity);
    if (!(strength >= 0 && strength <= 1)) return failure("intensity must be between 0 and 1.");
    if (video !== undefined && !/^[A-Za-z][\w-]*$/.test(String(video)))
      return failure("video must be an element id.");
    const probeDir = mkdtempSync(join(tmpdir(), "glintmotion-color-"));
    let match;
    try {
      await writeColorProbe(probeDir, sourceFile, referenceFile);
      let probeGraded = false;
      const renderProbe = async (lutText) => {
        writeFileSync(join(probeDir, "grade.cube"), lutText);
        if (!probeGraded) {
          const probeGrading = JSON.stringify({ lut: { src: "grade.cube", intensity: 1 } });
          const treatArgs = [
            "media-treatment",
            "--project",
            probeDir,
            "--file",
            "index.html",
            "--selector",
            "#source",
          ];
          const treat = await runCaptured(
            [...treatArgs, "--grading", probeGrading, "--apply", "--json"],
            probeDir,
            60,
          );
          if (treat.code !== 0)
            throw new Error(
              `Could not grade the color probe. ${tail(treat.stderr || treat.stdout, 600)}`,
            );
          probeGraded = true;
        }
        const output = join(probeDir, "probe.mp4");
        const args = [
          "render",
          probeDir,
          "--fps",
          "30",
          "--quality",
          "delivery",
          "--workers",
          "1",
          "--output",
          output,
        ];
        const run = await runCaptured(args, probeDir, 120);
        if (run.code !== 0 || !existsSync(output)) {
          throw new Error(
            `The engine could not render the color probe. ${tail(run.stderr || run.stdout, 600)}`,
          );
        }
        return readColorProbe(output);
      };
      match = await colorMatch(sourceFile, referenceFile, { renderProbe });
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
    const { cube, report } = match;
    const dir = app.projectDir();
    const stem = basename(sourceFile, extname(sourceFile)).replace(/[^A-Za-z0-9._-]+/g, "-");
    const lut = `${GRADES_DIR}/${stem}-match.cube`;
    mkdirSync(join(dir, GRADES_DIR), { recursive: true });
    writeFileSync(join(dir, lut), cube);
    if (video === undefined) return text({ lut, ...report });
    const grading = JSON.stringify({ lut: { src: lut, intensity: strength } });
    const args = [
      "media-treatment",
      "--project",
      dir,
      "--file",
      composition ?? "index.html",
      "--selector",
      `#${video}`,
    ];
    const run = await runCaptured([...args, "--grading", grading, "--apply", "--json"], dir, 60);
    if (run.code !== 0)
      return failure(
        `The LUT is at ${lut}, but grading #${video} failed. ${tail(run.stderr || run.stdout, 1200)}`,
      );
    return text({ lut, graded: `#${video}`, intensity: strength, ...report });
  }

  async function createSeries({ template, rows, name, open }) {
    const { dir, unknown } = app.createSeries({ template: String(template ?? ""), rows, name });
    if (open !== false) await app.openProject(dir);
    return text({
      path: dir,
      versions: rows.length,
      opened: open !== false,
      ...(unknown.length && {
        ignored: unknown,
        hint: "The template declares no variable with these ids.",
      }),
    });
  }

  async function seriesSheet({ at }) {
    const dir = app.projectDir();
    if (!existsSync(join(dir, SERIES_FILE))) {
      return failure(
        `The open project has no ${SERIES_FILE}. Make one with glintmotion_create_series.`,
      );
    }
    const times = Array.isArray(at) ? at.map(Number) : [];
    if (
      times.length === 0 ||
      times.length > MAX_SERIES_TIMES ||
      times.some((time) => !Number.isFinite(time) || time < 0)
    ) {
      return failure(`at must be 1 to ${MAX_SERIES_TIMES} non-negative times in seconds.`);
    }
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    const output = join(dir, "snapshots", `series_${stamp()}.jpg`);
    const args = [
      "compare",
      dir,
      "--batch",
      join(dir, SERIES_FILE),
      "--at",
      times.join(","),
      "--out",
      output,
      "--json",
    ];
    const run = await runCaptured(args, dir, 300);
    const report = parseJson(run.stdout);
    if (run.code !== 0 || !existsSync(output)) {
      return failure(
        `The series sheet failed (code ${run.code}). ${tail(run.stderr.trim() || run.stdout.trim(), 1500)}`,
      );
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            output,
            times: report?.times ?? times,
            repeated: report?.repeated ?? [],
          }),
        },
        image(readFileSync(output), "image/jpeg"),
      ],
    };
  }

  function renderReply(job) {
    const reply = text(
      job.status === "running"
        ? {
            ...job,
            hint: "Still rendering. Call glintmotion_render_status with this job and wait_seconds.",
          }
        : job,
    );
    return job.status === "failed" ? { ...reply, isError: true } : reply;
  }

  async function render(input) {
    const job = app.renders.start(app.projectDir(), input);
    return renderReply(
      await app.renders.wait(
        job.job,
        clampNumber(input.wait_seconds, 0, MAX_WAIT_S, RENDER_WAIT_S),
      ),
    );
  }

  async function renderStatus({ job, wait_seconds }) {
    if (!job) return text({ jobs: app.renders.list() });
    return renderReply(await app.renders.wait(job, clampNumber(wait_seconds, 0, MAX_WAIT_S, 0)));
  }

  const handlers = {
    glintmotion_create_project: createProject,
    glintmotion_session: session,
    glintmotion_check: check,
    glintmotion_motion_check: motionCheck,
    glintmotion_contact_sheet: contactSheet,
    glintmotion_inspect_media: inspectMedia,
    glintmotion_import_media: importMedia,
    glintmotion_color_match: matchColors,
    glintmotion_fit_video: fitVideo,
    glintmotion_simulator_take: simulatorTake,
    glintmotion_reference: reference,
    glintmotion_generate_music: music,
    glintmotion_render: render,
    glintmotion_render_status: renderStatus,
    glintmotion_render_cancel: ({ job }) => text(app.renders.cancel(job)),
    glintmotion_deliver: deliver,
    glintmotion_upload: upload,
    glintmotion_list_templates: () => text(app.listTemplates()),
    glintmotion_create_series: createSeries,
    glintmotion_series_sheet: seriesSheet,
    glintmotion_cli: cli,
    glintmotion_effects: effects,
    glintmotion_add_effect: addEffect,
    glintmotion_import: importWork,
    glintmotion_add_font: addFont,
  };

  return {
    /** The tool's reply, or null when `name` is not one of these tools. */
    call: (name, args) => (handlers[name] ? handlers[name](args ?? {}) : null),
  };
}
