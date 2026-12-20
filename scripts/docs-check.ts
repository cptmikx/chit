// Do the docs still match the code? A mechanical check, run in CI on every push and pull request (npm run check:docs).
// It catches drift a reader would trip on: a setting, an assistant tool or a script the docs never mention, a link or
// a screenshot that is gone, a licence that disagrees, someone's home folder left in a path. It does not judge whether the
// words are right: a person (or a reviewer) still reads the diff for that.
//
//   node scripts/docs-check.ts [root]      root: the tree to check (default: this repo)
//
// Exit 0: all good. Exit 1: one line per problem, file first.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
const problems: string[] = [];
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");
const has = (p: string): boolean => existsSync(join(ROOT, p));

/** Every file under `dir` (repo-relative), skipping what is built, installed or git's own. */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const p = dir ? `${dir}/${name}` : name;
    if (statSync(join(ROOT, p)).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk("");
const docs = files.filter((f) => f.endsWith(".md"));
const docText = docs.map((f) => read(f)).join("\n");
const mentioned = (word: string): boolean => new RegExp(`\\b${word}\\b`).test(docText);

// 1. Every setting the server reads is documented (README or docs/).
const main = read("src/server/main.ts");
for (const name of new Set([...main.matchAll(/\benv(?:\.([A-Z][A-Z0-9_]+)|\["([A-Z][A-Z0-9_]+)"\])/g)].map((m) => m[1] ?? m[2]))) {
  if (!mentioned(name)) problems.push(`src/server/main.ts: the setting ${name} is in no doc (README.md or docs/)`);
}

// 2. Every tool the assistant gets is documented.
const mcp = read("src/server/mcp.ts");
for (const name of new Set([...mcp.matchAll(/(?:registerTool\(\s*|\brun\()"(chit_[a-z_]+)"/g)].map((m) => m[1]!))) {
  if (!mentioned(name)) problems.push(`src/server/mcp.ts: the tool ${name} is in no doc`);
}

// 3. Every link, picture and path a doc points at exists; every `npm run x` is a script.
const scripts = Object.keys((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts);
for (const doc of docs) {
  const text = read(doc);
  const here = dirname(doc);
  const targets = [
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]!),
  ];
  for (const t of targets) {
    if (/^(?:[a-z]+:|#)/i.test(t)) continue; // a web address, a mail link, an anchor on the same page
    const path = t.replace(/[#?].*$/, "");
    if (path && !existsSync(resolve(ROOT, here, path))) problems.push(`${doc}: links to ${t}, which isn't there`);
  }
  for (const m of text.matchAll(/`((?:src|web|scripts|test|docs|brand)\/[A-Za-z0-9_./-]+?)(?::\d+)?`/g)) {
    const p = m[1]!;
    if (p.startsWith("web/dist/")) continue; // built by npm run build:web, not in the tree
    if (!p.includes("*") && !p.endsWith("/") && !has(p) && !has(relative(ROOT, resolve(ROOT, here, p)))) problems.push(`${doc}: names ${p}, which isn't there`);
  }
  for (const m of text.matchAll(/npm run ([a-z0-9:_-]+)/g)) {
    if (!scripts.includes(m[1]!)) problems.push(`${doc}: says "npm run ${m[1]}", but package.json has no such script`);
  }
}

// 4. One licence everywhere.
const LICENCE = "AGPL-3.0-or-later";
const pkg = JSON.parse(read("package.json")) as { license?: string };
if (pkg.license !== LICENCE) problems.push(`package.json: license is ${pkg.license}, not ${LICENCE}`);
const lock = has("package-lock.json") ? (JSON.parse(read("package-lock.json")) as { packages?: Record<string, { license?: string }> }) : null;
if (lock && lock.packages?.[""]?.license !== LICENCE) problems.push(`package-lock.json: the root package's license is not ${LICENCE}`);
if (!/GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/.test(read("LICENSE"))) problems.push("LICENSE: not the GNU AGPL version 3 text");
if (!read("README.md").includes(LICENCE)) problems.push(`README.md: never says ${LICENCE}`);

// 5. No one's home folder in the tree (the words are put together here so this file doesn't match itself).
const PRIVATE = [["/Us", "ers/"]].map((p) => p.join("")); // a home folder on a Mac; anything project-specific is checked
// before a push from a list kept outside the repo
const TEXT = /\.(?:md|ts|js|json|html|css|txt|toml|yml|yaml|svg|webmanifest|example)$|^(?:Dockerfile|LICENSE|\.env\.example)$/;
for (const f of files) {
  if (!TEXT.test(f.split("/").pop()!) || f === "scripts/docs-check.ts" || f === "package-lock.json") continue;
  const text = read(f);
  for (const word of PRIVATE) if (text.includes(word)) problems.push(`${f}: contains "${word}" (a home folder)`);
}

if (problems.length) {
  console.log(problems.join("\n"));
  console.log(`\n${problems.length} problem(s): the docs and the code disagree`);
  process.exit(1);
}
console.log("docs check: settings, tools, links, paths, scripts, licence and private words all fine");
