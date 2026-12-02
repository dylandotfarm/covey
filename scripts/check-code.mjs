#!/usr/bin/env node
/**
 * Two rules of structure for the TypeScript in this repository:
 *
 * - A function has 80 lines or less. The length of a function is its full
 *   span in lines, with the functions inside it, so a closure does not hide
 *   length from its parent.
 * - The code does not use the type `any`. Use a real type, or `unknown` and
 *   a narrow.
 *
 * The code had many breaks of both rules before this check existed, so the
 * check is a ratchet. `scripts/check-code-baseline.json` records each break
 * that is still in the code: the length of each long function, and the count
 * of `any` in each file. The check fails when a new break appears, or when a
 * recorded break gets worse. It also fails when a recorded break got better
 * and the baseline still holds the old number, because a loose baseline would
 * let the code grow back to that number.
 *
 *   node scripts/check-code.mjs            check (exit 1 on a failure)
 *   node scripts/check-code.mjs --update   write the baseline from the code
 *
 * Run `--update` only to record an improvement. The diff of the baseline is
 * then part of the pull request, and a number in it that goes up is a break
 * a reviewer can see.
 */
import ts from "typescript";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const LIMIT = 80;
const ROOT = new URL("..", import.meta.url).pathname;
const BASELINE = join(ROOT, "scripts/check-code-baseline.json");

/** The directories that hold TypeScript. The Rust client in `desktop/` has none. */
function roots() {
  const packages = readdirSync(join(ROOT, "packages")).flatMap((p) => ["src", "test"].map((d) => join(ROOT, "packages", p, d)));
  return [...packages, join(ROOT, "mobile/src")].filter((d) => existsSync(d));
}

/** Every `.ts` and `.tsx` file under `dir`. A `.d.ts` file holds no code. */
function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

function functionName(node, sf) {
  if (node.name) return node.name.getText(sf);
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) return parent.name.getText(sf);
  if (ts.isCallExpression(parent)) return `${parent.expression.getText(sf).slice(0, 40)}(…)`;
  return "<anonymous>";
}

/**
 * The breaks in one file. A long function is keyed by its name and the names
 * of the functions around it, so the key does not move when a line above it
 * changes. A second function of the same key in one file gets `#2`.
 */
function scan(file) {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const long = [];
  const seen = new Map();
  let anys = 0;
  const visit = (node, outer) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) anys++;
    let path = outer;
    if (ts.isFunctionLike(node) && node.body) {
      path = outer ? `${outer} > ${functionName(node, sf)}` : functionName(node, sf);
      const start = lineOf(node.getStart(sf));
      const length = lineOf(node.end) - start + 1;
      if (length > LIMIT) {
        const n = (seen.get(path) ?? 0) + 1;
        seen.set(path, n);
        long.push({ key: n === 1 ? path : `${path} #${n}`, line: start, length });
      }
    }
    ts.forEachChild(node, (child) => visit(child, path));
  };
  visit(sf, "");
  return { long, anys };
}

function current() {
  const functions = {};
  const any = {};
  const where = {};
  for (const file of roots().flatMap(sourceFiles).sort()) {
    const rel = relative(ROOT, file);
    const { long, anys } = scan(file);
    for (const f of long) {
      functions[`${rel} :: ${f.key}`] = f.length;
      where[`${rel} :: ${f.key}`] = `${rel}:${f.line}`;
    }
    if (anys > 0) any[rel] = anys;
  }
  return { functions, any, where };
}

const now = current();

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE, JSON.stringify({ limit: LIMIT, functions: now.functions, any: now.any }, null, 2) + "\n");
  const total = Object.values(now.any).reduce((a, b) => a + b, 0);
  console.log(`wrote ${relative(ROOT, BASELINE)}: ${Object.keys(now.functions).length} long functions, ${total} any`);
  process.exit(0);
}

const base = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : { functions: {}, any: {} };
const errors = [];
const stale = [];
for (const [key, length] of Object.entries(now.functions)) {
  const was = base.functions[key];
  if (was === undefined) errors.push(`${now.where[key]} ${key.split(" :: ")[1]} has ${length} lines. The limit is ${LIMIT}. Split the function.`);
  else if (length > was) errors.push(`${now.where[key]} ${key.split(" :: ")[1]} grew from ${was} to ${length} lines. The limit is ${LIMIT}. Split the function.`);
  else if (length < was) stale.push(`${key}: ${was} → ${length} lines`);
}
for (const key of Object.keys(base.functions)) {
  if (!(key in now.functions)) stale.push(`${key}: ${base.functions[key]} lines → within the limit, or gone`);
}
for (const [file, count] of Object.entries(now.any)) {
  const was = base.any[file] ?? 0;
  if (count > was) errors.push(`${file} uses the type any ${count} times, and the baseline allows ${was}. Use a real type, or unknown and a narrow.`);
  else if (count < was) stale.push(`${file}: ${was} → ${count} any`);
}
for (const file of Object.keys(base.any)) {
  if (!(file in now.any)) stale.push(`${file}: ${base.any[file]} → 0 any`);
}

if (errors.length) console.error(errors.join("\n"));
if (stale.length) {
  console.error(`${errors.length ? "\n" : ""}The code got better, and the baseline still allows the old numbers:\n  ${stale.join("\n  ")}\nRun node scripts/check-code.mjs --update and commit the baseline.`);
}
if (errors.length || stale.length) process.exit(1);
const total = Object.values(now.any).reduce((a, b) => a + b, 0);
console.log(`check-code: ${Object.keys(now.functions).length} long functions and ${total} any, none above the baseline`);
