import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeAttribute, seconds, uniqueId } from "./html-edit.mjs";

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);
const MEDIA = new Set([
  ...IMAGE,
  ...[".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mxf", ".mts", ".mpg", ".mpeg"],
  ...[".wav", ".mp3", ".m4a", ".aac", ".aif", ".aiff", ".flac", ".ogg", ".opus", ".caf"],
]);
const MAX_CLIPS = 2_000;
const MAX_SIDE = 16_384;
const EPSILON = 1e-6;

const schemaName = (node) => String(node?.OTIO_SCHEMA ?? "").split(".")[0];
const toSeconds = (time) => (time ? Number(time.value) / Number(time.rate) : 0);

function mediaOf(clip) {
  const references = clip.media_references;
  return references
    ? references[clip.active_media_reference_key ?? "DEFAULT_MEDIA"]
    : clip.media_reference;
}

function speedOf(clip, warnings, label) {
  let speed = 1;
  for (const effect of clip.effects ?? []) {
    if (schemaName(effect) === "LinearTimeWarp" && Number(effect.time_scalar) > 0)
      speed *= Number(effect.time_scalar);
    else
      warnings.push(
        `${label}: the effect ${effect.effect_name || effect.name || schemaName(effect)} was left out`,
      );
  }
  return speed;
}

/** The flat list of clips and transitions of an OpenTimelineIO file. */
export function readOtio(document) {
  if (schemaName(document) !== "Timeline") throw new Error("This OTIO file holds no timeline.");
  const warnings = [];
  const clips = [];
  const transitions = [];
  const lanes = { Video: 0, Audio: 0 };
  let fps = Number(document.global_start_time?.rate) || null;

  const tracks = document.tracks?.children ?? [];
  for (const track of tracks) {
    if (schemaName(track) !== "Track") {
      warnings.push(`a ${schemaName(track) || "nameless"} at the top of the timeline was left out`);
      continue;
    }
    if (track.enabled === false) continue;
    const audio = track.kind === "Audio";
    const lane = lanes[audio ? "Audio" : "Video"]++;
    let at = 0;
    let pending = null;
    let previous = null;
    for (const item of track.children ?? []) {
      const type = schemaName(item);
      if (type === "Transition") {
        pending = {
          kind: item.transition_type,
          before: toSeconds(item.in_offset),
          after: toSeconds(item.out_offset),
          from: previous,
        };
        continue;
      }
      const label = item.name || type;
      const available = type === "Clip" ? mediaOf(item)?.available_range : null;
      const range = item.source_range ?? available;
      if (!range)
        throw new Error(
          `${label}: its length is neither in the clip nor in its media, so nothing after it can be placed.`,
        );
      const duration = toSeconds(range.duration);
      if (!(duration >= 0)) throw new Error(`${label}: its duration cannot be read.`);
      fps ??= Number(range.duration.rate) || null;
      const start = at;
      at += duration;
      const media = type === "Clip" ? mediaOf(item) : null;
      previous = null;
      if (type !== "Gap" && item.enabled !== false && duration > 0) {
        if (type !== "Clip")
          warnings.push(
            `${label}: a nested ${type} was left as a gap; flatten it in the editor first`,
          );
        else if (schemaName(media) !== "ExternalReference")
          warnings.push(
            `${label}: its media is ${schemaName(media) === "MissingReference" || !media ? "missing" : `a ${schemaName(media)}`}, so it was left as a gap`,
          );
        else {
          const speed = speedOf(item, warnings, label);
          const origin = toSeconds(available?.start_time);
          const clip = {
            label,
            kind: audio ? "audio" : "video",
            start,
            duration,
            mediaStart: Math.max(0, toSeconds(range.start_time) - origin),
            mediaDuration: available ? toSeconds(available.duration) : null,
            speed,
            lane,
            source: media.target_url,
          };
          clips.push(clip);
          previous = clip;
        }
      }
      if (pending) {
        if (pending.from && previous) transitions.push({ ...pending, to: previous });
        else
          warnings.push(`the transition at ${seconds(start)} s joins nothing, so it became a cut`);
        pending = null;
      }
    }
    if (pending)
      warnings.push(
        `the transition at the end of ${track.name || "a track"} joins nothing, so it was left out`,
      );
    if ((track.markers ?? []).length)
      warnings.push(`${track.name || "a track"}: its markers were left out`);
  }
  return {
    fps,
    clips,
    transitions,
    warnings,
    duration: clips.reduce((end, clip) => Math.max(end, clip.start + clip.duration), 0),
  };
}

/** The clips of a "hyperframes-timeline/1" file, in the same form. */
export function readFlatTimeline(document) {
  if (!Array.isArray(document.clips) || document.clips.length === 0)
    throw new Error("The timeline has no clips.");
  const byId = new Map();
  const clips = document.clips.map((clip) => {
    if (!clip.id || byId.has(clip.id))
      throw new Error(`Clip ids must be unique: ${JSON.stringify(clip.id)}.`);
    if (
      !["video", "audio", "image"].includes(clip.kind) ||
      !(clip.start >= 0) ||
      !(clip.duration > 0) ||
      !clip.src
    ) {
      throw new Error(`The clip ${clip.id} needs kind, start, duration and src.`);
    }
    for (const key of ["start", "duration", "mediaStart", "mediaOrigin", "mediaDuration"])
      if (clip[key] != null && !Number.isFinite(clip[key]))
        throw new Error(`The clip ${clip.id}: ${key} must be a number.`);
    if (clip.playbackRate != null && !(Number.isFinite(clip.playbackRate) && clip.playbackRate > 0))
      throw new Error(`The clip ${clip.id}: playbackRate must be above 0.`);
    if (clip.trackIndex != null && !(Number.isInteger(clip.trackIndex) && clip.trackIndex >= 0))
      throw new Error(`The clip ${clip.id}: trackIndex must be a whole number, 0 or more.`);
    const out = {
      label: clip.label || clip.id,
      kind: clip.kind,
      start: clip.start,
      duration: clip.duration,
      mediaStart: Math.max(0, (clip.mediaStart ?? 0) - (clip.mediaOrigin ?? 0)),
      mediaDuration: clip.mediaDuration ?? null,
      speed: clip.playbackRate ?? 1,
      lane: clip.trackIndex ?? 0,
      source: clip.src,
    };
    byId.set(clip.id, out);
    return out;
  });
  const warnings = [...(document.warnings ?? [])];
  if ((document.transitions ?? []).length) warnings.push("its transitions became cuts");
  const rate = document.fps ? document.fps.num / document.fps.den : null;
  const end = clips.reduce((last, clip) => Math.max(last, clip.start + clip.duration), 0);
  return {
    fps: rate,
    width: document.width,
    height: document.height,
    mediaRoot: document.mediaRoot,
    clips,
    transitions: [],
    warnings,
    duration: Math.max(document.duration ?? 0, end),
  };
}

/**
 * Fits each transition to the footage there is. A crossfade needs the first clip to go on and
 * the second to begin early; one that asks for more than exists is shortened, or becomes a cut.
 */
export function planTransitions({ clips, transitions }) {
  const notes = [];
  const planned = [];
  for (const { kind, before, after, from, to } of transitions) {
    const at = to.start;
    const place = `the transition from ${from.label} to ${to.label} at ${seconds(at)} s`;
    if (kind && kind !== "SMPTE_Dissolve")
      notes.push(`${place} is a ${kind}; it became a crossfade`);
    if (!(before >= 0) || !(after >= 0) || before + after <= EPSILON) {
      notes.push(`${place} has no duration, so it is a cut`);
      continue;
    }
    if (Math.abs(from.start + from.duration - at) > EPSILON) {
      notes.push(`${place}: its clips do not touch, so it is a cut`);
      continue;
    }
    const lead = Math.min(before, to.mediaStart / to.speed, from.duration / 2);
    const spare =
      from.mediaDuration === null
        ? after
        : (from.mediaDuration - from.mediaStart) / from.speed - from.duration;
    const tail = Math.min(after, Math.max(0, spare), to.duration / 2);
    if (lead + tail <= EPSILON) {
      notes.push(`${place} needs footage beyond the cut and there is none, so it is a cut`);
      continue;
    }
    if (lead + tail < before + after - EPSILON)
      notes.push(
        `${place} was shortened from ${seconds(before + after)} to ${seconds(lead + tail)} s: there is no more footage`,
      );
    planned.push({ from, to, lead, tail });
  }
  // The clips grow under the crossfade; the cut points and the total length do not move.
  for (const { from, to, lead, tail } of planned) {
    from.duration += tail;
    to.start -= lead;
    to.mediaStart -= lead * to.speed;
    to.duration += lead;
    to.fadeIn = lead + tail;
    from.fadeOut = lead + tail;
    // Clips that overlap sit on two neighbouring tracks, as an editor lays them out.
    to.upper = !from.upper;
  }
  return { clips, notes };
}

function sourceFile(source, root) {
  const value = String(source);
  if (/^https?:/i.test(value)) return null;
  if (/^file:/i.test(value)) {
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  let path = value;
  try {
    path = decodeURIComponent(value);
  } catch {
    // Not encoded: the name really holds a percent sign.
  }
  if (!existsSync(isAbsolute(path) ? path : resolve(root, path))) path = value;
  return isAbsolute(path) ? path : resolve(root, path);
}

function copyMedia(clips, root, projectDir, warnings) {
  const names = new Map();
  const taken = new Set();
  const ready = [];
  for (const clip of clips) {
    const file = sourceFile(clip.source, root);
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      warnings.push(
        `${clip.label}: its media was not found (${basename(String(clip.source))}), so it was left as a gap`,
      );
      continue;
    }
    const real = realpathSync(file);
    // A timeline can come from someone else: it brings in media, never another file of this Mac.
    if (!MEDIA.has(extname(real).toLowerCase())) {
      warnings.push(
        `${clip.label}: ${basename(real)} is not a media file, so it was left as a gap`,
      );
      continue;
    }
    if (!names.has(real)) {
      const extension = extname(real).toLowerCase();
      const name = `${uniqueId(basename(real, extname(real)), taken)}${extension}`;
      mkdirSync(join(projectDir, "assets"), { recursive: true });
      // A clone on APFS: the media takes no extra room and the original is never touched.
      copyFileSync(real, join(projectDir, "assets", name), constants.COPYFILE_FICLONE);
      names.set(real, `assets/${name}`);
    }
    ready.push({
      ...clip,
      src: names.get(real),
      kind: clip.kind === "video" && IMAGE.has(extname(real).toLowerCase()) ? "image" : clip.kind,
    });
  }
  return ready;
}

/** Track numbers without gaps: pictures first, then sound. */
function numberTracks(clips) {
  const row = (clip) =>
    (clip.kind === "audio" ? 2 * MAX_CLIPS : 0) + clip.lane * 2 + (clip.upper ? 1 : 0);
  const rows = [...new Set(clips.map(row))].sort((a, b) => a - b);
  for (const clip of clips) clip.track = rows.indexOf(row(clip));
}

function clipMarkup(clip, index, { width, height, soundtracks }) {
  const common = `id="${escapeAttribute(clip.id)}" class="clip" data-start="${seconds(clip.start)}" data-duration="${seconds(clip.duration)}" data-track-index="${clip.track}"`;
  const media = `${clip.mediaStart > EPSILON ? ` data-media-start="${seconds(clip.mediaStart)}"` : ""}${clip.speed === 1 ? "" : ` data-playback-rate="${seconds(clip.speed)}"`}`;
  // The sound crosses over with the picture.
  const fades = `${clip.fadeIn ? ` data-fade-in="${seconds(clip.fadeIn)}"` : ""}${clip.fadeOut ? ` data-fade-out="${seconds(clip.fadeOut)}"` : ""}`;
  const src = `src="${escapeAttribute(clip.src)}"`;
  if (clip.kind === "audio")
    return `<audio ${common}${media}${fades} data-volume="1" ${src}></audio>`;
  const style = `style="position: absolute; left: 0; top: 0; width: ${width}px; height: ${height}px; object-fit: contain; z-index: ${clip.lane * MAX_CLIPS + index + 1}"`;
  if (clip.kind === "image") return `<img ${common} ${src} alt="" ${style} />`;
  const sound = !soundtracks && clip.hasAudio ? `data-has-audio="true"${fades}` : "muted";
  return `<video ${common}${media} ${sound} playsinline ${src} ${style}></video>`;
}

function page({ clips, width, height, fps, duration }) {
  const soundtracks = clips.some((clip) => clip.kind === "audio");
  const options = { width, height, soundtracks };
  numberTracks(clips);
  const fades = clips
    .filter((clip) => clip.fadeIn && clip.kind !== "audio")
    .map(
      (clip) =>
        `      tl.fromTo(${JSON.stringify(`#${clip.id}`)}, { opacity: 0 }, { opacity: 1, duration: ${seconds(clip.fadeIn)}, ease: "none" }, ${seconds(clip.start)});`,
    );
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${width}, height=${height}" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: #000; }
      #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${seconds(duration)}" data-width="${width}" data-height="${height}" data-fps="${seconds(fps)}">
      ${clips.map((clip, index) => clipMarkup(clip, index, options)).join("\n      ")}
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
${fades.join("\n")}${fades.length ? "\n" : ""}      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`;
}

export function readTimelineFile(file) {
  let document;
  try {
    document = JSON.parse(readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(`${basename(file)} is not readable JSON: ${error.message}`);
  }
  if (document?.OTIO_SCHEMA) return readOtio(document);
  if (document?.schema === "hyperframes-timeline/1") return readFlatTimeline(document);
  throw new Error(
    `${basename(file)} is neither an OpenTimelineIO (.otio) nor a hyperframes-timeline/1 file.`,
  );
}

function checkSettings({ width, height, fps, duration }) {
  const sideIsWrong = (side) => !Number.isInteger(side) || side < 1 || side > MAX_SIDE;
  if (sideIsWrong(width) || sideIsWrong(height))
    throw new Error(`The timeline's size must be whole numbers from 1 to ${MAX_SIDE}.`);
  if (!Number.isFinite(fps) || fps <= 0 || !Number.isFinite(duration) || duration <= 0)
    throw new Error("The timeline's frame rate and duration must be above 0.");
}

/**
 * Writes a timeline file as the project in `projectDir`. `probe` tells a media's size and
 * whether it has sound.
 */
export async function importTimeline({ file, projectDir, probe }) {
  const timeline = readTimelineFile(file);
  if (timeline.clips.length === 0)
    throw new Error(
      `Nothing to import: ${timeline.warnings.join("; ") || "the timeline has no clip with media"}.`,
    );
  if (timeline.clips.length > MAX_CLIPS)
    throw new Error(`${timeline.clips.length} clips: ${MAX_CLIPS} at most.`);
  const { clips: planned, notes } = planTransitions(timeline);
  const warnings = [...timeline.warnings, ...notes];
  const root = timeline.mediaRoot ? resolve(dirname(file), timeline.mediaRoot) : dirname(file);
  const clips = copyMedia(planned, root, projectDir, warnings);
  if (clips.length === 0) throw new Error(`None of the media was found. ${warnings.join("; ")}.`);

  const facts = new Map();
  for (const clip of clips) {
    if (clip.kind === "image") continue;
    if (!facts.has(clip.src)) facts.set(clip.src, await probe(join(projectDir, clip.src)));
    clip.hasAudio = facts.get(clip.src).hasAudio;
  }
  const sized = clips
    .map((clip) => facts.get(clip.src))
    .find((fact) => fact?.width && fact?.height);
  const taken = new Set(["root"]);
  for (const clip of clips) clip.id = uniqueId(clip.label, taken);
  const settings = {
    width: timeline.width ?? sized?.width ?? 1920,
    height: timeline.height ?? sized?.height ?? 1080,
    fps: timeline.fps ?? 30,
    duration: timeline.duration,
  };
  checkSettings(settings);
  writeFileSync(join(projectDir, "index.html"), page({ clips, ...settings }));
  return {
    ...settings,
    clips: clips.length,
    crossfades: clips.filter((clip) => clip.fadeIn).length,
    ...(warnings.length && { warnings }),
  };
}
