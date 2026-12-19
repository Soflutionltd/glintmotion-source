import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import {
  applyScene,
  findLibraryItem,
  installComponent,
  libraryDetails,
  loadLibrary,
} from "./library.mjs";
import { checkVariableValues, setVariables } from "./project-variables.mjs";
import { readVariables } from "./templates.mjs";

const made = [];
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "library-test-"));
  made.push(dir);
});
after(() => made.forEach((path) => rmSync(path, { recursive: true, force: true })));

describe("library", () => {
  it("ships every file its catalog names, under one name each", () => {
    const items = loadLibrary();
    assert.equal(new Set(items.map((item) => item.name)).size, items.length);
    for (const item of items.filter((entry) => entry.kind === "component")) {
      assert.equal(installComponent(item.name, dir).written.length, item.files.length);
    }
    for (const scene of items.filter((entry) => entry.kind === "scene")) {
      assert.ok(scene.uses.every((name) => findLibraryItem(name)?.kind === "component"));
    }
  });

  it("describes each effect's settings with a default inside its limits", () => {
    const { effects } = libraryDetails(findLibraryItem("element-effects"));
    assert.ok(effects.length >= 60);
    for (const effect of effects) {
      for (const [key, spec] of Object.entries(effect.params)) {
        if (spec.type === "number")
          assert.ok(spec.default >= spec.min && spec.default <= spec.max, `${effect.name}.${key}`);
      }
    }
  });

  it("keeps a component the person has edited", () => {
    installComponent("shape-morph", dir);
    const file = join(dir, "lib/glintmotion/shape-morph.js");
    writeFileSync(file, "// mine");
    assert.deepEqual(installComponent("shape-morph", dir).written, []);
    assert.equal(readFileSync(file, "utf8"), "// mine");
  });

  it("makes a scene that only needs files it brings", () => {
    applyScene("gallery-schedule", dir);
    const html = readFileSync(join(dir, "index.html"), "utf8");
    const local = [...html.matchAll(/(?:src=|url\()"((?:assets|lib)\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    assert.ok(local.length >= 5);
    for (const file of local) assert.ok(existsSync(join(dir, file)), file);
  });

  it("refuses an unknown scene", () => {
    assert.throws(() => applyScene("nope", dir), /Available: gallery-schedule/);
  });
});

describe("setVariables", () => {
  const snapshot = () => readFileSync(join(dir, "index.html"), "utf8");
  beforeEach(() => applyScene("gallery-schedule", dir));

  it("changes a picture, a duration and amounts together, and nothing else", () => {
    writeFileSync(join(dir, "assets/other.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const before = snapshot();
    const values = {
      artwork: "assets/other.svg",
      payments: 24,
      payment: 1934.5,
      amount_text: 'L\'œuvre & <le> "cadre" : {amount}',
    };
    const { changed } = setVariables(dir, values);
    assert.deepEqual(changed.payments, { from: 12, to: 24 });
    const now = Object.fromEntries(
      readVariables(dir).map((variable) => [variable.id, variable.default]),
    );
    for (const [id, value] of Object.entries(values)) assert.equal(now[id], value);
    assert.equal(now.amount, 20000);
    const rest = (html) => html.slice(html.indexOf("<head>"));
    assert.equal(rest(snapshot()), rest(before));
  });

  it("leaves the project as it was when one value is refused", () => {
    const before = snapshot();
    for (const [values, reason] of [
      [{ payment: 900, payments: 0 }, /payments: must be 1 or more/],
      [{ payment: 900, payments: 2.5 }, /steps of 1/],
      [{ payment: 900, artwork: "assets/missing.png" }, /no file at assets\/missing\.png/],
      [{ payment: 900, artwork: "../outside.png" }, /file of the project/],
      [{ currency: "EURO" }, /not a currency/],
      [{ locale: "français" }, /not a known language/],
      [{ rent: 3 }, /not a variable of this project/],
    ]) {
      assert.throws(() => setVariables(dir, values), reason);
      assert.equal(snapshot(), before);
    }
  });

  it("gives every reason at once", () => {
    assert.equal(
      checkVariableValues(dir, { payments: "x", amount: -1, accent: "url(x)" }).length,
      3,
    );
  });
});
