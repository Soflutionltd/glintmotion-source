import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { addGoogleFont } from "./google-fonts.mjs";
import { appendToRoot, findRoot } from "./html-edit.mjs";
import { importKind, importLottie, prepareRemotionImport } from "./imports.mjs";
import { importTimeline, planTransitions, readOtio } from "./timeline-import.mjs";

const made = [];
let dir;
let project;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "imports-test-"));
  made.push(dir);
  project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "index.html"), BLANK);
});
after(() => made.forEach((path) => rmSync(path, { recursive: true, force: true })));

const BLANK = `<!doctype html>
<html><head><style>/* </div> */</style></head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="1920" data-height="1080">
      <div id="a" class="clip" data-track-index="0"><div>x</div></div>
    </div>
    <div>after</div>
  </body></html>`;

const time = (value, rate = 25) => ({ OTIO_SCHEMA: "RationalTime.1", value, rate });
const range = (start, duration) => ({
  OTIO_SCHEMA: "TimeRange.1",
  start_time: time(start),
  duration: time(duration),
});
const clip = (
  name,
  start,
  duration,
  { media = `${name}.mov`, available = range(0, 1000), ...rest } = {},
) => ({
  OTIO_SCHEMA: "Clip.2",
  name,
  source_range: range(start, duration),
  active_media_reference_key: "DEFAULT_MEDIA",
  media_references: {
    DEFAULT_MEDIA: media
      ? { OTIO_SCHEMA: "ExternalReference.1", target_url: media, available_range: available }
      : { OTIO_SCHEMA: "MissingReference.1" },
  },
  ...rest,
});
const gap = (duration) => ({ OTIO_SCHEMA: "Gap.1", source_range: range(0, duration) });
const fade = (before, after, kind = "SMPTE_Dissolve") => ({
  OTIO_SCHEMA: "Transition.1",
  transition_type: kind,
  in_offset: time(before),
  out_offset: time(after),
});
const timeline = (...tracks) => ({
  OTIO_SCHEMA: "Timeline.1",
  tracks: {
    OTIO_SCHEMA: "Stack.1",
    children: tracks.map(([kind, ...children]) => ({ OTIO_SCHEMA: "Track.1", kind, children })),
  },
});

describe("OTIO", () => {
  it("places clips after gaps and cuts, from each media's own start", () => {
    const { clips, fps, duration } = readOtio(
      timeline(
        [
          "Video",
          gap(25),
          clip("a", 90050, 50, { available: range(90000, 500) }),
          clip("b", 10, 25),
        ],
        ["Audio", clip("c", 0, 100)],
      ),
    );
    assert.equal(fps, 25);
    assert.equal(duration, 4);
    assert.deepEqual(
      clips.map(({ label, kind, start, duration: length, mediaStart }) => [
        label,
        kind,
        start,
        length,
        mediaStart,
      ]),
      [
        ["a", "video", 1, 2, 2],
        ["b", "video", 3, 1, 0.4],
        ["c", "audio", 0, 4, 0],
      ],
    );
  });

  it("keeps what it cannot read as a gap, and says so", () => {
    const { clips, warnings } = readOtio(
      timeline([
        "Video",
        clip("lost", 0, 25, { media: null }),
        { OTIO_SCHEMA: "Stack.1", name: "nest", source_range: range(0, 25), children: [] },
        clip("b", 0, 25),
      ]),
    );
    assert.equal(clips.length, 1);
    assert.equal(clips[0].start, 2);
    assert.equal(warnings.length, 2);
  });

  it("reads a constant speed", () => {
    const { clips } = readOtio(
      timeline([
        "Video",
        clip("a", 0, 25, { effects: [{ OTIO_SCHEMA: "LinearTimeWarp.1", time_scalar: 2 }] }),
      ]),
    );
    assert.equal(clips[0].speed, 2);
  });
});

describe("planTransitions", () => {
  const planned = (...track) => {
    const read = readOtio(timeline(["Video", ...track]));
    return planTransitions(read);
  };

  it("overlaps both clips without moving the cut or the end", () => {
    const { clips, notes } = planned(clip("a", 0, 50), fade(5, 10), clip("b", 25, 50));
    assert.deepEqual(notes, []);
    assert.equal(clips[0].duration, 2.4);
    assert.equal(clips[1].start, 1.8);
    assert.equal(clips[1].mediaStart, 0.8);
    assert.equal(clips[1].start + clips[1].duration, 4);
    assert.ok(Math.abs(clips[1].fadeIn - 0.6) < 1e-9);
  });

  it("shortens one that asks for more footage than there is", () => {
    const { clips, notes } = planned(
      clip("a", 0, 50, { available: range(0, 55) }),
      fade(25, 25),
      clip("b", 5, 50),
    );
    assert.ok(Math.abs(clips[1].fadeIn - 0.4) < 1e-9);
    assert.match(notes[0], /shortened from 2 to 0\.4 s/);
  });

  it("makes a cut when there is no footage, no duration or no neighbour", () => {
    assert.match(
      planned(clip("a", 0, 50, { available: range(0, 50) }), fade(5, 5), clip("b", 0, 50)).notes[0],
      /there is none, so it is a cut/,
    );
    assert.match(planned(clip("a", 0, 50), fade(0, 0), clip("b", 25, 50)).notes[0], /no duration/);
    assert.match(
      readOtio(timeline(["Video", fade(5, 5), clip("b", 25, 50)])).warnings[0],
      /joins nothing/,
    );
  });

  it("names a transition it cannot reproduce", () => {
    assert.match(
      planned(clip("a", 0, 50), fade(5, 5, "Custom_Wipe"), clip("b", 25, 50)).notes[0],
      /Custom_Wipe; it became a crossfade/,
    );
  });
});

describe("importTimeline", () => {
  const probe = async () => ({ hasAudio: true, width: 1280, height: 720 });

  it("writes an editable project and leaves the media where they are", async () => {
    writeFileSync(join(dir, "A & B.mov"), "media");
    const file = join(dir, "cut.otio");
    writeFileSync(
      file,
      JSON.stringify(
        timeline(
          [
            "Video",
            clip('A "1"', 0, 50, { media: "A%20&%20B.mov" }),
            fade(5, 5),
            clip("b", 25, 50, { media: "A & B.mov" }),
          ],
          ["Audio", clip("gone", 0, 50)],
        ),
      ),
    );
    const report = await importTimeline({ file, projectDir: project, probe });
    assert.equal(report.clips, 2);
    assert.equal(report.duration, 4);
    assert.equal(report.width, 1280);
    assert.match(report.warnings[0], /gone: its media was not found/);
    const html = readFileSync(join(project, "index.html"), "utf8");
    assert.match(findRoot(html).tag, /data-duration="4"/);
    assert.equal(html.match(/<video /g).length, 2);
    assert.match(html, /tl\.fromTo\("#b", \{ opacity: 0 \}/);
    assert.equal(html.match(/data-fade-(in|out)="0\.4"/g).length, 2);
    assert.deepEqual(
      [...html.matchAll(/data-track-index="(\d)"/g)].map((match) => match[1]),
      ["0", "1"],
    );
    assert.equal(readFileSync(join(dir, "A & B.mov"), "utf8"), "media");
  });

  it("refuses a file without any media it can find", async () => {
    const file = join(dir, "cut.otio");
    writeFileSync(file, JSON.stringify(timeline(["Video", clip("x", 0, 5)])));
    await assert.rejects(
      importTimeline({ file, projectDir: project, probe }),
      /None of the media was found/,
    );
    assert.equal(readFileSync(join(project, "index.html"), "utf8"), BLANK);
  });
});

describe("appendToRoot", () => {
  it("adds inside the root, whatever the nesting, and lengthens it only when needed", () => {
    const html = appendToRoot(BLANK, "<i></i>", 5);
    assert.ok(
      html.indexOf("<i></i>") > html.indexOf('id="a"') &&
        html.indexOf("<i></i>") < html.indexOf("after"),
    );
    assert.match(html, /data-duration="5"/);
    assert.match(appendToRoot(BLANK, "<i></i>", 1), /data-duration="2"/);
  });
});

describe("importLottie", () => {
  const animation = {
    v: "5.7",
    fr: 30,
    ip: 0,
    op: 90,
    w: 500,
    h: 500,
    layers: [{ nm: "</script>" }],
  };
  const write = (data) => {
    const file = join(dir, "My icon.json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };

  it("becomes a timed scene of the project", () => {
    const file = write(animation);
    assert.equal(importKind(file), "lottie");
    const result = importLottie({ file, projectDir: project, at: 1 });
    assert.equal(result.duration, 3);
    const html = readFileSync(join(project, "index.html"), "utf8");
    assert.match(
      html,
      /data-composition-src="compositions\/my-icon\.html" data-start="1" data-duration="3" data-track-index="1"/,
    );
    assert.match(findRoot(html).tag, /data-duration="4"/);
    const scene = readFileSync(join(project, result.scene), "utf8");
    assert.equal(scene.match(/<\/script>/g).length, 2);
    assert.equal(importLottie({ file, projectDir: project }).id, "my-icon-2");
  });

  it("refuses one whose pictures are elsewhere, and changes nothing", () => {
    const file = write({ ...animation, assets: [{ p: "a.png", u: "images/", e: 0 }] });
    assert.throws(() => importLottie({ file, projectDir: project }), /embedded/);
    assert.equal(readFileSync(join(project, "index.html"), "utf8"), BLANK);
  });
});

describe("prepareRemotionImport", () => {
  it("sizes the project, brings the assets and lists what stands in the way", () => {
    const source = join(dir, "video");
    mkdirSync(join(source, "src"), { recursive: true });
    mkdirSync(join(source, "public"));
    writeFileSync(join(source, "public/logo.svg"), "<svg/>");
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ dependencies: { remotion: "4" } }),
    );
    writeFileSync(
      join(source, "src/Root.tsx"),
      '<Composition id="Intro" component={Intro} durationInFrames={5 * 30} fps={30} width={1080} height={1920} />\n<Composition id="Other" component={O} durationInFrames={n} fps={30} width={10} height={10} />',
    );
    writeFileSync(join(source, "src/Intro.tsx"), "\nconst [a] = useState(0);");
    assert.equal(importKind(source), "remotion");
    const report = prepareRemotionImport({ dir: source, projectDir: project });
    assert.equal(report.duration, 5);
    assert.equal(report.compositions.length, 2);
    assert.deepEqual(
      report.findings.map((finding) => finding.file),
      ["src/Intro.tsx:2"],
    );
    assert.match(
      findRoot(readFileSync(join(project, "index.html"), "utf8")).tag,
      /data-duration="5" data-width="1080" data-height="1920" data-fps="30"/,
    );
    assert.equal(readFileSync(join(project, "assets/logo.svg"), "utf8"), "<svg/>");
    assert.match(
      prepareRemotionImport({ dir: source, projectDir: project, composition: "Other" }).toFill,
      /frames/,
    );
    assert.throws(
      () => prepareRemotionImport({ dir: source, projectDir: project, composition: "No" }),
      /There are: Intro, Other/,
    );
  });
});

describe("what an import may touch", () => {
  const lottie = () => {
    const file = join(dir, "Intro.json");
    writeFileSync(file, JSON.stringify({ fr: 30, ip: 0, op: 30, w: 10, h: 10, layers: [] }));
    return file;
  };

  it("never replaces a scene or a Lottie file of the same name, whatever its case", () => {
    mkdirSync(join(project, "compositions"));
    mkdirSync(join(project, "assets"));
    writeFileSync(join(project, "compositions/Intro.html"), "mine");
    writeFileSync(join(project, "assets/intro-2.lottie.json"), "mine");
    assert.equal(importLottie({ file: lottie(), projectDir: project }).id, "intro-3");
    assert.equal(readFileSync(join(project, "compositions/Intro.html"), "utf8"), "mine");
    assert.equal(readFileSync(join(project, "assets/intro-2.lottie.json"), "utf8"), "mine");
  });

  it("refuses a start that is not a number", () => {
    const before = readFileSync(join(project, "index.html"), "utf8");
    assert.throws(() => importLottie({ file: lottie(), projectDir: project, at: "4" }), /at must/);
    assert.equal(readFileSync(join(project, "index.html"), "utf8"), before);
  });

  const flat = (over, src) => {
    const file = join(dir, "flat.json");
    const only = { id: "a", kind: "image", start: 0, duration: 1, src };
    writeFileSync(
      file,
      JSON.stringify({
        schema: "hyperframes-timeline/1",
        width: 100,
        height: 100,
        clips: [only],
        ...over,
      }),
    );
    return importTimeline({ file, projectDir: project, probe: async () => ({}) });
  };

  it("refuses a size that is not a number, so no markup gets in", async () => {
    writeFileSync(join(dir, "a.png"), "png");
    await assert.rejects(flat({ width: '1920"><script>x()</script>' }, "a.png"), /size must be/);
    assert.equal(readFileSync(join(project, "index.html"), "utf8"), BLANK);
  });

  it("brings in media only", async () => {
    writeFileSync(join(dir, "id_rsa"), "secret");
    await assert.rejects(flat({}, "id_rsa"), /id_rsa is not a media file/);
    assert.ok(!existsSync(join(project, "assets/id_rsa")));
  });

  it("follows a link of public/ only inside the Remotion project", () => {
    const source = join(dir, "remotion-links");
    mkdirSync(join(source, "public"), { recursive: true });
    mkdirSync(join(source, "media"));
    writeFileSync(join(dir, "outside.txt"), "outside");
    writeFileSync(join(source, "media/in.svg"), "<svg/>");
    writeFileSync(
      join(source, "Root.tsx"),
      '<Composition id="A" durationInFrames={30} fps={30} width={10} height={10} />',
    );
    symlinkSync(join(source, "media/in.svg"), join(source, "public/in.svg"));
    symlinkSync(join(dir, "outside.txt"), join(source, "public/out.txt"));
    const report = prepareRemotionImport({ dir: source, projectDir: project });
    assert.match(report.notCopied, /out\.txt/);
    assert.ok(lstatSync(join(project, "assets/in.svg")).isFile());
    assert.ok(!existsSync(join(project, "assets/out.txt")));
  });
});

describe("addGoogleFont", () => {
  const css = ["latin", "cyrillic"]
    .map(
      (subset) =>
        `/* ${subset} */\n@font-face {\n  font-family: 'Lora';\n  font-weight: 400;\n  src: url(https://fonts.gstatic.com/s/${subset}.woff2) format('woff2');\n}`,
    )
    .join("\n");
  const answer = (font) => async (url) =>
    String(url).includes("css2") ? new Response(css) : new Response(font);

  it("brings only the scripts asked for, with a stylesheet that uses them", async () => {
    const result = await addGoogleFont({
      family: "Lora",
      weights: [400],
      projectDir: project,
      fetchImpl: answer("wOF2data"),
    });
    assert.equal(result.files.length, 1);
    const [file] = result.files;
    assert.match(file, /^assets\/fonts\/lora-latin-[0-9a-f]{8}\.woff2$/);
    const sheet = readFileSync(join(project, "assets/fonts/lora.css"), "utf8");
    assert.ok(sheet.includes(`url("${file.split("/").pop()}")`));
  });

  it("keeps the weights added before, and adds each only once", async () => {
    const add = (weight) =>
      addGoogleFont({
        family: "Lora",
        weights: [weight],
        projectDir: project,
        fetchImpl: async (url) =>
          String(url).includes("css2")
            ? new Response(css.replaceAll("400", String(weight)))
            : new Response(`wOF2-${weight}`),
      });
    const [first] = (await add(400)).files;
    await add(700);
    await add(700);
    const sheet = readFileSync(join(project, "assets/fonts/lora.css"), "utf8");
    assert.deepEqual(sheet.match(/font-weight: \d+/g), ["font-weight: 400", "font-weight: 700"]);
    assert.equal(readFileSync(join(project, first), "utf8"), "wOF2-400");
  });

  it("stops reading a file that is too large", async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    await assert.rejects(
      addGoogleFont({ family: "Lora", projectDir: project, fetchImpl: answer(endless) }),
      /more than 5242880 bytes/,
    );
    assert.ok(sent < 10, `${sent} MB were read`);
  });

  it("writes nothing when a file is not a font", async () => {
    await assert.rejects(
      addGoogleFont({ family: "Lora", projectDir: project, fetchImpl: answer("<html>") }),
      /not a web font/,
    );
    assert.throws(() => readFileSync(join(project, "assets/fonts/lora.css")));
  });

  it("explains an unknown family or weight", async () => {
    await assert.rejects(
      addGoogleFont({
        family: "Nope",
        projectDir: project,
        fetchImpl: async () => new Response("", { status: 400 }),
      }),
      /Google Fonts has no Nope in 400, 700/,
    );
  });
});
