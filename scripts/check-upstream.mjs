#!/usr/bin/env node
// Reports how far this fork is behind HyperFrames. It adds HyperFrames' release tags
// to this repository and prints a summary; it never merges, commits or publishes.
//
//   node scripts/check-upstream.mjs            human-readable
//   node scripts/check-upstream.mjs --json     one JSON object
//
// Exit code: 0 up to date, 1 behind, 2 the check itself failed.
import { execFileSync } from "node:child_process";

const UPSTREAM = "https://github.com/heygen-com/hyperframes.git";
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 }).trim();

const versionOf = (tag) => TAG.exec(tag).slice(1).map(Number);

function newestFirst(left, right) {
  const [a, b] = [versionOf(left), versionOf(right)];
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
}

const releases = (...args) =>
  git("tag", ...args)
    .split("\n")
    .filter((tag) => TAG.test(tag))
    .sort(newestFirst);

function readDrift() {
  git("fetch", "--quiet", "--no-tags", UPSTREAM, "refs/tags/v*:refs/tags/v*");
  const [merged] = releases("--merged", "HEAD");
  const [latest] = releases();
  if (!merged || !latest) throw new Error("no HyperFrames release tag found in this repository");
  const base = git("merge-base", "HEAD", latest);
  const changedIn = (range) =>
    new Set(git("diff", "--name-only", range).split("\n").filter(Boolean));
  const ours = changedIn(`${base}..HEAD`);
  return {
    merged,
    latest,
    commitsBehind: Number(git("rev-list", "--count", `HEAD..${latest}`)),
    filesChangedOnBothSides: [...changedIn(`${base}..${latest}`)].filter((file) => ours.has(file)),
  };
}

try {
  const drift = readDrift();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(drift, null, 2));
  } else if (drift.commitsBehind === 0) {
    console.log(`Up to date with HyperFrames ${drift.merged}.`);
  } else {
    console.log(`HyperFrames ${drift.latest} is out; this fork holds ${drift.merged}.`);
    console.log(`${drift.commitsBehind} commits to merge. Files to review by hand:`);
    for (const file of drift.filesChangedOnBothSides) console.log(`  ${file}`);
  }
  process.exitCode = drift.commitsBehind === 0 ? 0 : 1;
} catch (error) {
  console.error(`Could not compare with HyperFrames: ${error.message}`);
  process.exitCode = 2;
}
