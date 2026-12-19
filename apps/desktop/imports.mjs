import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import {
  appendToRoot,
  escapeAttribute,
  findRoot,
  readAttribute,
  seconds,
  uniqueId,
} from "./html-edit.mjs";

const SOURCE = /\.(tsx|ts|jsx|js|mjs)$/;
const SKIPPED = new Set(["node_modules", ".git", "out", "build", "dist", ".next", ".remotion"]);
const MAX_SOURCE_FILES = 2_000;
// Pinned like the engine's own Lottie blocks, which the engine knows how to wait for and seek.
const LOTTIE_PLAYER =
  "https://cdn.jsdelivr.net/npm/lottie-web@5.12.2/build/player/lottie_light.min.js";

/** What `source` is: "timeline", "lottie", "remotion", or null. */
export function importKind(source) {
  if (statSync(source).isDirectory()) {
    const manifest = join(source, "package.json");
    if (!existsSync(manifest)) return null;
    const { dependencies, devDependencies } = JSON.parse(readFileSync(manifest, "utf-8"));
    return { ...dependencies, ...devDependencies }.remotion ? "remotion" : null;
  }
  const extension = extname(source).toLowerCase();
  if (extension === ".otio") return "timeline";
  if (extension !== ".json") return null;
  const document = JSON.parse(readFileSync(source, "utf-8"));
  if (document?.schema === "hyperframes-timeline/1" || document?.OTIO_SCHEMA) return "timeline";
  return Array.isArray(document?.layers) && Number(document?.fr) > 0 ? "lottie" : null;
}

// ── Lottie ──────────────────────────────────────────────────────────────────

/** Adds a Lottie file to the project as a scene of its own, placed on the timeline. */
export function importLottie({ file, projectDir, at = 0, duration, loop = false }) {
  const animation = JSON.parse(readFileSync(file, "utf-8"));
  const own = (animation.op - animation.ip) / animation.fr;
  if (!(own > 0) || !(animation.w > 0) || !(animation.h > 0))
    throw new Error("This Lottie file has no duration or no size.");
  const external = (animation.assets ?? []).filter(
    (asset) => asset.p && !asset.e && !String(asset.p).startsWith("data:"),
  );
  if (external.length)
    throw new Error(
      `This Lottie file needs ${external.length} pictures that are not inside it. Export it again with its images embedded.`,
    );
  const length = duration === undefined ? own : duration;
  if (!Number.isFinite(length) || length <= 0) throw new Error("duration must be above 0 s.");
  if (!Number.isFinite(at) || at < 0) throw new Error("at must be a time in seconds, 0 or more.");

  const index = join(projectDir, "index.html");
  const html = readFileSync(index, "utf-8");
  const root = findRoot(html);
  const taken = new Set(
    [...html.matchAll(/\s(?:id|data-composition-id)\s*=\s*["']([^"']+)["']/g)].map((match) =>
      match[1].toLowerCase(),
    ),
  );
  const compositions = join(projectDir, "compositions");
  // In lower case, as the id will be: the Mac's disk takes Intro.html and intro.html for one file.
  for (const [folder, ending] of [
    [compositions, ".html"],
    [join(projectDir, "assets"), ".lottie.json"],
  ])
    if (existsSync(folder))
      for (const name of readdirSync(folder)) taken.add(basename(name.toLowerCase(), ending));
  const id = uniqueId(basename(file, extname(file)), taken);
  mkdirSync(compositions, { recursive: true });
  mkdirSync(join(projectDir, "assets"), { recursive: true });
  // Inlined in the scene: reading it over the network would race the first frame.
  const data = JSON.stringify(animation).replace(/</g, "\\u003c");
  writeFileSync(join(projectDir, "assets", `${id}.lottie.json`), JSON.stringify(animation));
  writeFileSync(
    join(compositions, `${id}.html`),
    `<template id="${id}-template">
  <div id="root" data-composition-id="${id}" data-width="${readAttribute(root.tag, "data-width") ?? animation.w}" data-height="${readAttribute(root.tag, "data-height") ?? animation.h}" data-duration="${seconds(length)}">
    <div id="${id}-stage"></div>
    <style>
      #root { position: absolute; inset: 0; }
      #${id}-stage { width: 100%; height: 100%; }
    </style>
    <script src="${LOTTIE_PLAYER}"></script>
    <script>
      const animation = lottie.loadAnimation({
        container: document.getElementById("${id}-stage"),
        renderer: "svg",
        loop: ${Boolean(loop)},
        autoplay: false,
        rendererSettings: { runExpressions: false, preserveAspectRatio: "xMidYMid meet" },
        animationData: ${data},
      });
      window.__hfLottie = window.__hfLottie || [];
      window.__hfLottie.push(animation);
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
      tl.to({}, { duration: ${seconds(length)} });
      window.__timelines["${id}"] = tl;
    </script>
  </div>
</template>
`,
  );
  const lanes = [...html.matchAll(/data-track-index\s*=\s*["'](\d+)["']/g)].map((match) =>
    Number(match[1]),
  );
  const lane = lanes.length ? Math.max(...lanes) + 1 : 0;
  const host = `<div id="${id}" class="clip" data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${seconds(at)}" data-duration="${seconds(length)}" data-track-index="${lane}" data-track-kind="graphics" style="position: absolute; inset: 0; z-index: ${lane + 1}"></div>`;
  writeFileSync(index, appendToRoot(html, host, at + length));
  return {
    id,
    scene: `compositions/${id}.html`,
    start: at,
    duration: length,
    ...(length > own &&
      !loop && { note: `The animation lasts ${seconds(own)} s; its last picture then holds.` }),
  };
}

// ── Remotion projects ───────────────────────────────────────────────────────

function sourceFiles(dir) {
  const out = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE.test(entry.name)) out.push(path);
      if (out.length > MAX_SOURCE_FILES)
        throw new Error(
          `More than ${MAX_SOURCE_FILES} source files: give the folder of the video project itself.`,
        );
    }
  };
  walk(dir);
  return out;
}

/** The value of a JSX property when it is written out: a number, a product of numbers, or text. */
function literal(tag, name) {
  const match = new RegExp(`\\b${name}=(?:"([^"]*)"|\\{\\s*([^}]*?)\\s*\\})`).exec(tag);
  if (!match) return null;
  const value = match[1] ?? match[2];
  if (match[1] === undefined && /^[\d\s.*]+$/.test(value))
    return value.split("*").reduce((product, part) => product * Number(part), 1);
  return match[1] ?? (/^["'`]([^"'`$]*)["'`]$/.exec(value)?.[1] || null);
}

// What each feature means for the translation. The reading of the code stays with the agent.
const FEATURES = [
  {
    uses: /\buse(State|Reducer)\b/,
    level: "blocker",
    say: "state kept between frames: host it or rewrite it from the time alone",
  },
  {
    uses: /\buseEffect\s*\(/,
    level: "blocker",
    say: "effects run after drawing: rewrite from the time alone",
  },
  {
    uses: /\bMath\.random\s*\(|\bDate\.now\s*\(/,
    level: "blocker",
    say: "changes at every render: use a seeded value",
  },
  { uses: /\bdelayRender\b/, level: "check", say: "becomes a window.__hf.buildReady promise" },
  { uses: /@remotion\/three/, level: "check", say: "host the 3D scene and draw it from hf-seek" },
  { uses: /@remotion\/lottie/, level: "check", say: "import its JSON with glintmotion_import" },
  {
    uses: /@remotion\/google-fonts/,
    level: "check",
    say: "add the family with glintmotion_add_font",
  },
  {
    uses: /@remotion\/transitions/,
    level: "check",
    say: "its scenes overlap: subtract each transition from the total length",
  },
  { uses: /@remotion\/rive/, level: "blocker", say: "render it to a video first" },
];

export function readRemotionProject(dir) {
  const compositions = [];
  const findings = [];
  for (const file of sourceFiles(dir)) {
    const code = readFileSync(file, "utf-8");
    const path = relative(dir, file);
    for (const [tag] of code.matchAll(/<(?:Composition|Still)\b[\s\S]*?\/>/g)) {
      compositions.push({
        id: literal(tag, "id"),
        file: path,
        frames: tag.startsWith("<Still") ? 1 : literal(tag, "durationInFrames"),
        fps: literal(tag, "fps"),
        width: literal(tag, "width"),
        height: literal(tag, "height"),
        component: /\bcomponent=\{\s*([\w.]+)\s*\}/.exec(tag)?.[1] ?? null,
      });
    }
    for (const { uses, level, say } of FEATURES) {
      const match = uses.exec(code);
      if (match)
        findings.push({
          level,
          file: `${path}:${code.slice(0, match.index).split("\n").length}`,
          say,
        });
    }
  }
  return { compositions, findings };
}

/** Copies `from` into `to`. A link is followed only to a file of `root`; the others are returned. */
function copyPublicFiles(from, to, root) {
  const left = [];
  const home = realpathSync(root) + sep;
  const walk = (folder, target) => {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path, join(target, entry.name));
      else if (entry.isFile() || isFileOf(path, home)) copyFileSync(path, join(target, entry.name));
      else left.push(relative(from, path));
    }
  };
  walk(from, to);
  return left;
}

function isFileOf(link, home) {
  if (!existsSync(link)) return false;
  return realpathSync(link).startsWith(home) && statSync(link).isFile();
}

/**
 * Prepares a blank project for a composition's translation: right size, length and frame rate,
 * its public files in assets/, and what stands in the way.
 */
export function prepareRemotionImport({ dir, projectDir, composition }) {
  const { compositions, findings } = readRemotionProject(dir);
  if (compositions.length === 0) throw new Error("No <Composition> was found in this project.");
  const chosen = composition
    ? compositions.find((item) => item.id === composition)
    : compositions[0];
  if (!chosen)
    throw new Error(
      `No composition ${composition}. There are: ${compositions.map((item) => item.id ?? "(computed id)").join(", ")}.`,
    );
  const unknown = ["frames", "fps", "width", "height"].filter(
    (key) => typeof chosen[key] !== "number" || !(chosen[key] > 0),
  );
  const size = {
    width: chosen.width || 1920,
    height: chosen.height || 1080,
    fps: chosen.fps || 30,
  };
  const duration = (chosen.frames || 300) / size.fps;

  const index = join(projectDir, "index.html");
  const html = readFileSync(index, "utf-8");
  const root = findRoot(html);
  const set = (tag, name, value) => {
    const pattern = new RegExp(`(\\s${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`);
    return pattern.test(tag)
      ? tag.replace(pattern, `$1"${escapeAttribute(value)}"`)
      : tag.replace(/\s*>$/, ` ${name}="${escapeAttribute(value)}">`);
  };
  let tag = root.tag;
  for (const [name, value] of [
    ["data-duration", seconds(duration)],
    ["data-width", size.width],
    ["data-height", size.height],
    ["data-fps", seconds(size.fps)],
  ])
    tag = set(tag, name, value);
  writeFileSync(index, html.slice(0, root.start) + tag + html.slice(root.start + root.tag.length));
  const assets = join(dir, "public");
  const left = existsSync(assets) ? copyPublicFiles(assets, join(projectDir, "assets"), dir) : [];

  return {
    composition: chosen,
    compositions: compositions.map(({ id, file }) => ({ id, file })),
    duration,
    ...size,
    assetsCopied: existsSync(assets),
    ...(left.length && { notCopied: `links that leave the project: ${left.join(", ")}` }),
    ...(unknown.length && {
      toFill: `${unknown.join(", ")}: computed in the code, so a usual value was written`,
    }),
    findings,
    next: `The project is ready, not translated. Follow the remotion-to-hyperframes skill on ${join(dir, chosen.file)}, then compare with a render of the original: glintmotion_cli ['diff', '<original.mp4>', '.'].`,
  };
}
