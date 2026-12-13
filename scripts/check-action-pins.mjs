#!/usr/bin/env node
// BRA-548: every `uses:` in .github/workflows/*.yml and .github/actions/**/action.yml must be
// pinned to a full 40-hex commit SHA with a version comment (`owner/name[/path]@<sha> # <version>`).
// Local actions (./...) and docker://...@sha256:<digest> are exempt. Fail closed: finding no
// workflow file is an error. Zero dependencies (node built-ins only).
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40} # \S.*$/;
const DOCKER_PINNED = /^docker:\/\/\S+@sha256:[0-9a-f]{64}(?: #.*)?$/;

const KEY = String.raw`(?:uses|"uses"|'uses')`;
const BLOCK_USES = new RegExp(String.raw`^\s*(?:-\s+)*${KEY}\s*:(?:\s+(.*)|)$`);
const FLOW_USES = new RegExp(String.raw`[{,]\s*${KEY}\s*:\s*`);

// Reads one scalar at the start of `s`. Returns { value, comment } (comment = text after `#`, or "").
function readScalar(s, flow) {
  s = s.trim();
  const q = s[0];
  if (q === '"' || q === "'") {
    const end = s.indexOf(q, 1);
    if (end > 0) return { value: s.slice(1, end), comment: commentOf(s.slice(end + 1)) };
  }
  if (flow) {
    const end = s.search(/[,}]/);
    return { value: (end < 0 ? s : s.slice(0, end)).trim(), comment: commentOf(end < 0 ? "" : s.slice(end)) };
  }
  const hash = s.search(/(^|\s)#/);
  if (hash < 0) return { value: s, comment: "" };
  return { value: s.slice(0, hash).trim(), comment: commentOf(s.slice(hash)) };
}

function commentOf(rest) {
  const m = /(?:^|\s)#\s*(\S.*)$/.exec(rest);
  return m ? m[1].trim() : "";
}

function isPinned({ value, comment }) {
  if (value.startsWith("./")) return true;
  if (DOCKER_PINNED.test(value)) return true;
  return PINNED.test(`${value}${comment ? ` # ${comment}` : ""}`);
}

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    throw e;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
}

export function listWorkflowFiles(root) {
  const all = [];
  walk(join(root, ".github", "workflows"), all);
  walk(join(root, ".github", "actions"), all);
  return all.filter((p) => {
    const rel = relative(join(root, ".github"), p).split(/[\\/]/);
    if (rel[0] === "workflows") return rel.length === 2 && /\.ya?ml$/.test(rel[1]);
    return /^action\.ya?ml$/.test(rel[rel.length - 1]);
  });
}

export function checkPins(root) {
  const files = listWorkflowFiles(root);
  const violations = [];
  let uses = 0;
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      let scalar;
      let ref;
      const block = BLOCK_USES.exec(line);
      const flow = !block && line.includes("{") ? FLOW_USES.exec(line) : null;
      if (block) {
        const rest = (block[1] ?? "").trim();
        if (rest === "" || /^[|>][+-]?\d*(\s+#.*)?$/.test(rest)) {
          // block scalar or value on a continuation line: the value is the next non-empty line
          const header = commentOf(rest);
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === "") j += 1;
          const next = j < lines.length ? readScalar(lines[j], false) : { value: "", comment: "" };
          scalar = { value: next.value, comment: next.comment || header };
          ref = next.value;
        } else {
          scalar = readScalar(rest, false);
          ref = rest;
        }
      } else if (flow) {
        scalar = readScalar(line.slice(flow.index + flow[0].length), true);
        const tail = commentOf(line.slice(line.lastIndexOf("}") + 1));
        if (!scalar.comment) scalar.comment = tail;
        ref = scalar.value;
      } else return;
      uses += 1;
      if (isPinned(scalar)) return;
      violations.push({ file: relative(root, file), line: i + 1, ref: ref || scalar.value });
    });
  }
  return { files: files.length, uses, violations };
}

// Entry guard (fail closed): realpath both sides; if that fails, run when argv[1] names this file.
export function isMainModule(argv1, selfUrl, real = realpathSync) {
  if (!argv1) return false;
  const self = fileURLToPath(selfUrl);
  try {
    return real(resolve(argv1)) === real(self);
  } catch {
    return resolve(argv1) === self || basename(argv1) === basename(self);
  }
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  let result;
  try {
    result = checkPins(root);
  } catch (e) {
    console.error(`check-action-pins: cannot scan ${root}: ${e.message} (fail closed)`);
    return 1;
  }
  const { files, uses, violations } = result;
  if (files === 0) {
    console.error("check-action-pins: no workflow files found (fail closed)");
    return 1;
  }
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: action is not pinned to a 40-hex SHA with a version comment: ${v.ref}`);
  }
  if (violations.length > 0) return 1;
  console.log(`check-action-pins: ok (${files} files, ${uses} uses: lines)`);
  return 0;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
