import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CSS_URL = "https://fonts.googleapis.com/css2";
const FILE_HOST = "fonts.gstatic.com";
const TIMEOUT_MS = 20_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SHEET_BYTES = 1024 * 1024;
// Google answers with woff2 and one file per script only to a browser it knows.
const BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
export const DEFAULT_SUBSETS = ["latin", "latin-ext"];

function familyQuery(family, weights, italic) {
  const axes = italic
    ? weights.flatMap((weight) => [`0,${weight}`, `1,${weight}`]).sort()
    : weights.map(String);
  return `${CSS_URL}?family=${encodeURIComponent(family).replace(/%20/g, "+")}:${italic ? "ital," : ""}wght@${axes.join(";")}&display=block`;
}

/** The body of `response`, given up as soon as it passes `limit` bytes. */
async function readAtMost(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`Google Fonts sent more than ${limit} bytes for one file.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** What a face draws: two faces with the same key are the same one. */
const faceKey = (body) =>
  ["font-style", "font-weight", "unicode-range"]
    .map((name) => new RegExp(`${name}\\s*:\\s*([^;]+)`).exec(body)?.[1].replace(/\s+/g, "") ?? "")
    .join("|");

/**
 * Downloads a Google Fonts family into the project, so that previews and exports draw it
 * without the network. Returns the stylesheet to link.
 */
export async function addGoogleFont({
  family,
  weights = [400, 700],
  italic = false,
  subsets = DEFAULT_SUBSETS,
  projectDir,
  fetchImpl = fetch,
}) {
  const name = String(family ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 ]{0,60}$/.test(name))
    throw new Error("family must be a Google Fonts name such as Playfair Display.");
  const wanted = [...new Set(weights.map(Number))].sort((a, b) => a - b);
  if (
    wanted.length === 0 ||
    wanted.some((weight) => !Number.isInteger(weight) || weight < 1 || weight > 1000)
  ) {
    throw new Error("weights must be whole numbers from 1 to 1000, e.g. [400, 700].");
  }
  const response = await fetchImpl(familyQuery(name, wanted, italic), {
    headers: { "User-Agent": BROWSER },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 400)
    throw new Error(
      `Google Fonts has no ${name} in ${wanted.join(", ")}${italic ? " with italics" : ""}. Check the name and its weights.`,
    );
  if (!response.ok) throw new Error(`Google Fonts answered ${response.status}.`);
  const css = (await readAtMost(response, MAX_SHEET_BYTES)).toString("utf-8");

  const faces = [...css.matchAll(/\/\*\s*([\w[\]-]+)\s*\*\/\s*@font-face\s*\{([^}]*)\}/g)]
    .map(([, subset, body]) => ({ subset, body, url: /url\((https:[^)]+)\)/.exec(body)?.[1] }))
    .filter((face) => subsets.includes(face.subset) && face.url);
  if (faces.length === 0) {
    const offered = [
      ...new Set([...css.matchAll(/\/\*\s*([\w[\]-]+)\s*\*\//g)].map((match) => match[1])),
    ];
    throw new Error(
      `${name} has none of the scripts ${subsets.join(", ")}. It offers: ${offered.join(", ")}.`,
    );
  }
  // A variable family serves one file for all its weights: it is downloaded once.
  const urls = [...new Set(faces.map((face) => face.url))];
  if (urls.some((url) => new URL(url).host !== FILE_HOST))
    throw new Error("Google Fonts pointed to an unexpected server.");
  const files = await Promise.all(
    urls.map(async (url) => {
      const file = await fetchImpl(url, {
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!file.ok) throw new Error(`A file of ${name} answered ${file.status}.`);
      const bytes = await readAtMost(file, MAX_FILE_BYTES);
      if (bytes.subarray(0, 4).toString("latin1") !== "wOF2")
        throw new Error(`A file of ${name} is not a web font.`);
      return bytes;
    }),
  );

  // Everything has arrived: only now is the project written to.
  const slug = name.toLowerCase().replace(/ +/g, "-");
  const folder = join(projectDir, "assets", "fonts");
  mkdirSync(folder, { recursive: true });
  // Named by content: a weight added later never replaces the file of an earlier one.
  const names = urls.map((url, index) => {
    const { subset } = faces.find((face) => face.url === url);
    const print = createHash("sha256").update(files[index]).digest("hex").slice(0, 8);
    return `${slug}-${subset}-${print}.woff2`;
  });
  names.forEach((file, index) => writeFileSync(join(folder, file), files[index]));
  const sheetFile = join(folder, `${slug}.css`);
  const sheet = existsSync(sheetFile) ? readFileSync(sheetFile, "utf-8").trimEnd() : "";
  const present = new Set(
    [...sheet.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((match) => faceKey(match[1])),
  );
  const added = faces
    .filter((face) => !present.has(faceKey(face.body)))
    .map(
      (face) =>
        `@font-face {${face.body.replace(/url\([^)]*\)/, `url("${names[urls.indexOf(face.url)]}")`)}}`,
    );
  writeFileSync(sheetFile, `${[sheet, ...added].filter(Boolean).join("\n")}\n`);
  return {
    family: name,
    weights: wanted,
    files: names.map((file) => `assets/fonts/${file}`),
    link: `<link rel="stylesheet" href="assets/fonts/${slug}.css" />`,
    use: `font-family: "${name}", sans-serif;`,
  };
}
