import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { readVariables } from "./templates.mjs";

const COLOR =
  /^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|(rgb|rgba|hsl|hsla|oklch|lab)\([^<>"']*\)|[a-z]+)$/i;
const DECLARATION = /(data-composition-variables\s*=\s*)(?:"([^"]*)"|'([^']*)')/;

function mediaProblem(dir, value) {
  if (/^(https?|data):/i.test(value)) return null;
  const file = resolve(dir, value);
  const inside = relative(dir, file);
  if (isAbsolute(value) || inside.startsWith(".."))
    return "must be a file of the project: bring it in with glintmotion_import_media";
  if (!existsSync(file) || !statSync(file).isFile()) return `no file at ${value} in the project`;
  if (relative(realpathSync(dir), realpathSync(file)).startsWith(".."))
    return `${value} is a link to a file outside the project: bring it in with glintmotion_import_media`;
  return null;
}

function formatProblem(format, value) {
  if (format === "currency" && !Intl.supportedValuesOf("currency").includes(value))
    return `${JSON.stringify(value)} is not a currency code such as EUR`;
  if (format === "locale") {
    try {
      if (Intl.NumberFormat.supportedLocalesOf(value).length) return null;
    } catch {
      // An ill-formed tag is as unusable as an unknown one.
    }
    return `${JSON.stringify(value)} is not a known language such as fr-FR`;
  }
  return null;
}

/** Why `value` cannot be given to `variable`, or null. */
function problemWith(dir, variable, value) {
  switch (variable.type) {
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "must be a number";
      if (variable.min !== undefined && value < variable.min)
        return `must be ${variable.min} or more`;
      if (variable.max !== undefined && value > variable.max)
        return `must be ${variable.max} or less`;
      if (Number.isInteger(variable.step) && (value - (variable.min ?? 0)) % variable.step !== 0) {
        return `must go by steps of ${variable.step} from ${variable.min ?? 0}`;
      }
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : "must be true or false";
    case "color":
      return typeof value === "string" && COLOR.test(value.trim())
        ? null
        : "must be a colour such as #ef6a2a";
    case "enum": {
      const choices = (variable.options ?? []).map((option) => option?.value ?? option);
      return choices.includes(value) ? null : `must be one of ${choices.join(", ")}`;
    }
    default: {
      // Fonts and pictures may be objects: their shape is the engine's to check.
      if (
        typeof value === "object" &&
        value !== null &&
        (variable.type === "font" || variable.type === "image")
      )
        return null;
      if (typeof value !== "string") return "must be text";
      if (variable.maxLength !== undefined && value.length > variable.maxLength)
        return `is ${value.length} characters long, ${variable.maxLength} at most`;
      if (variable.type === "image" || variable.format === "image")
        return value ? mediaProblem(dir, value) : "must name a file";
      return formatProblem(variable.format, value);
    }
  }
}

/** Every reason the values cannot be applied, together. */
export function checkVariableValues(dir, values) {
  if (
    typeof values !== "object" ||
    values === null ||
    Array.isArray(values) ||
    Object.keys(values).length === 0
  ) {
    throw new Error('variables must be an object of variable values, e.g. {"payments": 24}.');
  }
  const declared = new Map(readVariables(dir).map((variable) => [variable.id, variable]));
  if (declared.size === 0) throw new Error("This project declares no variables.");
  return Object.entries(values).flatMap(([id, value]) => {
    const variable = declared.get(id);
    if (!variable)
      return [`${id}: not a variable of this project (${[...declared.keys()].join(", ")})`];
    const problem = problemWith(dir, variable, value);
    return problem ? [`${id}: ${problem}`] : [];
  });
}

/**
 * Sets several variables of the project together: all of them, or none when one is refused.
 * Only their default values change in index.html.
 */
export function setVariables(dir, values) {
  const problems = checkVariableValues(dir, values);
  if (problems.length) throw new Error(`Nothing was changed. ${problems.join("; ")}.`);
  const file = join(dir, "index.html");
  const html = readFileSync(file, "utf-8");
  const before = readVariables(dir);
  const after = before.map((variable) =>
    Object.hasOwn(values, variable.id) ? { ...variable, default: values[variable.id] } : variable,
  );
  const changed = before.filter(
    (variable, index) => JSON.stringify(variable) !== JSON.stringify(after[index]),
  );
  if (changed.length) {
    const encoded =
      `[\n${after.map((variable) => `    ${JSON.stringify(variable)}`).join(",\n")}\n  ]`
        .replace(/&/g, "&amp;")
        .replace(/'/g, "&#39;")
        .replace(/</g, "&lt;");
    const next = html.replace(DECLARATION, (_match, name) => `${name}'${encoded}'`);
    // Written beside, then moved over: the studio never reads half a file.
    const staged = `${file}.glintmotion-${process.pid}`;
    try {
      writeFileSync(staged, next);
      renameSync(staged, file);
    } finally {
      rmSync(staged, { force: true });
    }
  }
  return {
    changed: Object.fromEntries(
      changed.map((variable) => [variable.id, { from: variable.default, to: values[variable.id] }]),
    ),
    values: Object.fromEntries(after.map((variable) => [variable.id, variable.default])),
  };
}
