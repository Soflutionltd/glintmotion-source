import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { readVariables } from "./templates.mjs";

/** The components and scenes shipped inside the app: they install offline. */
const LIBRARY_DIR = join(dirname(fileURLToPath(import.meta.url)), "library");
const INSTALL_DIR = join("lib", "glintmotion");

export function loadLibrary() {
  const { items, license, author } = JSON.parse(
    readFileSync(join(LIBRARY_DIR, "catalog.json"), "utf8"),
  );
  return items.map((item) => ({ ...item, license, author }));
}

export const findLibraryItem = (name) => loadLibrary().find((item) => item.name === name);

/** Copies a component into the project. A file the person has edited is kept, unless `force`. */
export function installComponent(name, projectDir, { force = false } = {}) {
  const item = findLibraryItem(name);
  if (!item) throw new Error(`The app has no component named ${name}.`);
  if (item.kind === "scene") {
    throw new Error(
      `${name} is a whole scene: create a project from it with glintmotion_create_project and template "${name}".`,
    );
  }
  const written = [];
  const kept = [];
  for (const file of item.files) {
    const target = join(projectDir, INSTALL_DIR, file);
    const source = readFileSync(join(LIBRARY_DIR, name, file));
    if (existsSync(target) && !force && !readFileSync(target).equals(source)) {
      kept.push(join(INSTALL_DIR, file));
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
    written.push(join(INSTALL_DIR, file));
  }
  return {
    name,
    written,
    ...(kept.length && {
      kept,
      note: "These files were edited in this project and were left as they are.",
    }),
    scripts: item.files.map((file) => `<script src="${INSTALL_DIR}/${file}"></script>`),
    ...(item.needs.length && { needs: item.needs }),
    usage: item.usage,
  };
}

/** Read then written: the packaged app holds these files in an archive that cpSync cannot copy. */
function copyFolder(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) copyFolder(source, target);
    else writeFileSync(target, readFileSync(source));
  }
}

/** Replaces a blank project's content with a library scene and the components it uses. */
export function applyScene(name, projectDir) {
  const item = findLibraryItem(name);
  if (item?.kind !== "scene") {
    const scenes = loadLibrary().filter((entry) => entry.kind === "scene");
    throw new Error(
      `No scene named ${name}. Available: ${scenes.map((entry) => entry.name).join(", ")}.`,
    );
  }
  copyFolder(join(LIBRARY_DIR, name), projectDir);
  for (const component of item.uses) installComponent(component, projectDir, { force: true });
  return item;
}

/** The settings of an item: each effect with its parameters, or a scene's variables. */
export function libraryDetails(item) {
  if (item.kind === "scene") return { variables: readVariables(join(LIBRARY_DIR, item.name)) };
  if (item.name !== "element-effects") {
    const source = readFileSync(join(LIBRARY_DIR, item.name, item.files[0]), "utf8");
    return {
      reference: source
        .slice(0, source.indexOf("*/"))
        .replace(/^\/?\s?\*\s?/gm, "")
        .trim(),
    };
  }
  // The script describes its own effects: read from it, the list cannot drift.
  const window = { addEventListener() {} };
  const document = { readyState: "loading", addEventListener() {} };
  runInNewContext(readFileSync(join(LIBRARY_DIR, item.name, item.files[0]), "utf8"), {
    window,
    document,
  });
  return { effects: JSON.parse(JSON.stringify(window.glintEffects.catalog)) };
}
