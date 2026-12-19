/** Small, text-preserving edits of a composition's HTML: the rest of the file keeps its bytes. */

export const escapeAttribute = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const TOKENS =
  /<!--[\s\S]*?-->|<(script|style|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/?([a-z][a-z0-9-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/** The root composition's opening tag and where its content ends. */
export function findRoot(html) {
  let open = null;
  let depth = 0;
  for (const token of html.matchAll(TOKENS)) {
    const name = token[2]?.toLowerCase();
    if (!name) continue;
    const closing = token[0].startsWith("</");
    if (!open) {
      if (!closing && name !== "html" && /\sdata-composition-id\s*=/.test(token[0])) {
        open = { name, start: token.index, tag: token[0] };
      }
      continue;
    }
    if (VOID.has(name) || token[0].endsWith("/>") || name !== open.name) continue;
    if (!closing) depth += 1;
    else if (depth > 0) depth -= 1;
    else return { ...open, contentEnd: token.index };
  }
  throw new Error("index.html has no root composition (an element with data-composition-id).");
}

export function readAttribute(tag, name) {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return match ? (match[1] ?? match[2]) : null;
}

/** Adds `markup` as the root's last child, and lengthens the root so that it covers `end`. */
export function appendToRoot(html, markup, end) {
  const root = findRoot(html);
  const duration = Number(readAttribute(root.tag, "data-duration"));
  const longer = end !== undefined && Number.isFinite(duration) && end > duration;
  const tag = longer
    ? root.tag.replace(/(\sdata-duration\s*=\s*)(?:"[^"]*"|'[^']*')/, `$1"${seconds(end)}"`)
    : root.tag;
  const body = html.slice(root.start + root.tag.length, root.contentEnd);
  return `${html.slice(0, root.start)}${tag}${body.trimEnd()}\n      ${markup}\n    ${html.slice(root.contentEnd)}`;
}

/** Seconds as the composition writes them: six decimals at most, no trailing zeros. */
export const seconds = (value) => String(Math.round(value * 1e6) / 1e6);

/** An id made from `label` that `taken` does not hold yet; it is added to `taken`. */
export function uniqueId(label, taken) {
  const base =
    String(label ?? "")
      .normalize("NFD")
      .replace(/[^\w]+/g, "-")
      .replace(/^[-_\d]+|[-_]+$/g, "")
      .toLowerCase()
      .slice(0, 40) || "clip";
  let id = base;
  for (let index = 2; taken.has(id); index += 1) id = `${base}-${index}`;
  taken.add(id);
  return id;
}
