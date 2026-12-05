/**
 * The built-in GitHub preset (#251, step 2): its parsers, its guard, and the
 * whole path from a `Forge` method through the runner to a `gh` that is a
 * script on the PATH. Nothing here reaches GitHub.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BUILTIN_GITHUB_DIR, builtinGithubPreset } from "./builtin.js";
import { presetForge } from "./preset.js";
import { VERB_NAMES } from "./verbs.js";

/** What `forge/github.mjs` exports, as far as a test reads it. */
interface Script {
  assertReadOnly(args: string[]): void;
  parsePullRequest(j: object): { author: string | null; reviews: object[]; comments: object[]; files: string[] };
  parseIssueItem(j: object): { kind: string; state: string; labels: string[]; body: string; comments: object[] };
  parsePullRequestItem(j: object): { kind: string; state: string; files: string[]; mergedAt: string | null };
  parseRunIssue(j: object): object;
  parseRunPullRequest(list: unknown, branch: string): object | null;
  parsePullRequestUrl(out: string): { number: number; url: string } | null;
  uploadRequest(file: { name: string; contentType: string; bytes: Buffer }, id: number, token: string): { url: string; init: { method: string; headers: object; body: Buffer } };
  parseUploadAnswer(text: string): string | null;
  UPLOAD_URL: string;
  ghError(e: object): string;
}
const script = (await import(pathToFileURL(join(BUILTIN_GITHUB_DIR, "forge/github.mjs")).href)) as Script;

test("the built-in preset gives every verb covey owns, and no other", () => {
  const preset = builtinGithubPreset();
  assert.equal(preset.source, "built-in");
  assert.deepEqual(Object.keys(preset.verbs).sort(), [...VERB_NAMES].sort());
  assert.ok(preset.verbs.merge![1]!.endsWith("forge/github.mjs"), "the path is resolved into the install");
});

test("the read path allows the reads, and refuses every command that can change a repository", () => {
  for (const args of [["pr", "view", "b", "--json", "number"], ["issue", "view", "45"], ["api", "repos/o/r/commits/main"], ["api", "--method=get", "x"]]) assert.doesNotThrow(() => script.assertReadOnly(args));
  for (const args of [["pr", "merge", "60"], ["pr", "create"], ["issue", "close", "1"], ["auth", "token"], ["api", "-X", "POST", "x"], ["api", "x", "-f", "a=b"]]) assert.throws(() => script.assertReadOnly(args), /refuses|writes|sends a body/, args.join(" "));
});

test("gh pr view output becomes the facts the watch reads", () => {
  const facts = script.parsePullRequest({
    number: 7, url: "https://github.com/o/r/pull/7", author: { login: "agent" }, headRefName: "covey/abc", baseRefName: "main", headRefOid: "abc", state: "OPEN", isDraft: false,
    mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", additions: 1, deletions: 0, files: [{ path: "a.ts" }],
    statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
    reviews: [{ id: "PRR_1", author: { login: "dylan" }, state: "CHANGES_REQUESTED", body: "no", submittedAt: "2026-09-21T10:00:00Z" }],
    comments: [{ id: "IC_1", author: { login: "dylan" }, body: "hi", createdAt: "2026-09-21T10:00:00Z", url: "https://github.com/o/r/pull/7#issuecomment-1" }],
  });
  assert.equal(facts.author, "agent");
  assert.deepEqual(facts.reviews, [{ id: "PRR_1", author: "dylan", state: "CHANGES_REQUESTED", body: "no", submittedAt: "2026-09-21T10:00:00Z", url: null }]);
  assert.deepEqual(facts.comments, [{ id: "IC_1", author: "dylan", body: "hi", createdAt: "2026-09-21T10:00:00Z", url: "https://github.com/o/r/pull/7#issuecomment-1", path: null, line: null }]);
  assert.deepEqual(facts.files, ["a.ts"]);
});

test("the items read as they did: a merged pull request, an issue with nothing on it, an empty list", () => {
  const pr = script.parsePullRequestItem({ number: 107, state: "MERGED", mergedAt: "t", files: [{ path: "README.md" }], labels: [{ name: "x" }] });
  assert.deepEqual([pr.kind, pr.state, pr.files, pr.mergedAt], ["pull", "MERGED", ["README.md"], "t"]);
  const bare = script.parseIssueItem({ number: 1 });
  assert.deepEqual([bare.kind, bare.state, bare.body, bare.comments], ["issue", "OPEN", "", []]);
  assert.equal(script.parseIssueItem({ number: 1, state: "closed" }).state, "CLOSED");
  assert.deepEqual(script.parseRunIssue({ number: 45, title: "Fix", url: "u", state: "OPEN", labels: [{ name: "bug" }, "p1"] }), { number: 45, title: "Fix", url: "u", state: "OPEN", labels: ["bug", "p1"] });
  assert.equal(script.parseRunPullRequest([], "b"), null);
  assert.deepEqual(script.parseRunPullRequest([{ number: 7, title: "C", url: "u", state: "OPEN", isDraft: true }], "covey/abc"), { number: 7, title: "C", url: "u", state: "OPEN", isDraft: true, headRefName: "covey/abc" });
});

test("the number of a new pull request is read from the URL gh prints, and nothing else", () => {
  assert.deepEqual(script.parsePullRequestUrl("Creating pull request\n\nhttps://github.com/o/r/pull/95\n"), { number: 95, url: "https://github.com/o/r/pull/95" });
  assert.equal(script.parsePullRequestUrl("Warning: 1 uncommitted change\n"), null);
});

test("the upload is the request the web form makes, and only a user attachment is an answer", () => {
  const bytes = Buffer.from("MP4!");
  const { url, init } = script.uploadRequest({ name: "demo.mp4", contentType: "video/mp4", bytes }, 1371967523, "gho_x");
  assert.equal(url, `${script.UPLOAD_URL}?name=demo.mp4&content_type=video%2Fmp4&repository_id=1371967523`);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { Authorization: "Bearer gho_x", Accept: "application/json", "Content-Type": "video/mp4" });
  assert.equal(script.parseUploadAnswer('{"url":"https://github.com/user-attachments/assets/8b5a"}'), "https://github.com/user-attachments/assets/8b5a");
  assert.equal(script.parseUploadAnswer('{"url":"https://evil.example/x"}'), null);
  assert.equal(script.parseUploadAnswer("<html>"), null);
});

test("a gh failure is said in words a person can act on", () => {
  assert.equal(script.ghError({ code: "ENOENT" }), "gh is not installed on this machine");
  assert.match(script.ghError({ stderr: "please run:  gh auth login" }), /not logged in/);
});

// ---- the whole path, with a gh that is a script ------------------------------

const root = mkdtempSync(join(tmpdir(), "covey-gh-"));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, "bin");
const log = join(root, "calls.log");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const key = a.slice(0, 2).join(" ");
if (key === "pr view" && a[2] === "hidden") { console.error("GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)"); process.exit(1); }
if (key === "pr view" && a[2] === "nope") { console.error("no pull requests found for branch \\"nope\\""); process.exit(1); }
if (key === "pr view") { console.log(JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7", title: "T", author: { login: "agent" }, headRefName: "b", baseRefName: "main", headRefOid: "abc", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "", additions: 1, deletions: 0, files: [{ path: "a.ts" }], statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: [], comments: [] })); process.exit(0); }
if (key === "pr merge" || key === "pr comment") { console.log("https://github.com/o/r/pull/7#issuecomment-1"); process.exit(0); }
if (key === "issue view") { console.error("GraphQL: Could not resolve to an issue with the number of 99."); process.exit(1); }
if (a[0] === "api" && a[1].endsWith("/pulls/7/comments")) { console.log(JSON.stringify([{ id: "9", author: "r", body: "b", createdAt: null, url: null, path: "a.ts", line: 3 }])); process.exit(0); }
if (a[0] === "api" && a[1].startsWith("repos/{owner}/{repo}/commits/")) { console.error("HTTP 404: Not Found"); process.exit(1); }
console.error("gh: not logged in; run gh auth login"); process.exit(1);
`);
chmodSync(join(bin, "gh"), 0o755);
const env = { PATH: `${bin}:${process.env.PATH}` };
const forge = (o: object = {}) => presetForge({ cwd: root, ...o }, { ...builtinGithubPreset(), env });
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);

test("end to end: a pull request is read through the script, and 'none' is null while a failure is not", async () => {
  const pr = await forge().pullRequest("b");
  assert.equal(pr?.number, 7);
  assert.equal(pr?.checks[0]?.conclusion, "SUCCESS");
  assert.equal(await forge().pullRequest("nope"), null, "no pull request on the branch is an ordinary fact");
  assert.equal(await forge().issue(99), null);
  assert.equal(await forge().baseHead("main"), null, "a 404 on the base is none");
  await assert.rejects(forge().repository(), /not logged in/, "a gh that is logged out is never read as none");
  await assert.rejects(forge().pullRequest("hidden"), /Could not resolve to a Repository/, "a repository the token cannot see is never read as no pull request");
  assert.deepEqual((await forge().reviewComments(7))[0], { id: "9", author: "r", body: "b", createdAt: null, url: null, path: "a.ts", line: 3 });
});

test("end to end: a merge and a comment reach gh as arguments, and a title with shell characters stays one argument", async () => {
  const f = forge({ allowMerge: true, allowComment: true });
  await f.mergePullRequest!(7, "squash");
  const title = "$(rm -rf ~) `x` \"y\"; 'z'";
  assert.deepEqual(await f.commentPullRequest!(7, title), { url: "https://github.com/o/r/pull/7#issuecomment-1" });
  const all = calls();
  assert.deepEqual(all.find((c) => c[1] === "merge"), ["pr", "merge", "7", "--squash"]);
  assert.deepEqual(all.find((c) => c[1] === "comment"), ["pr", "comment", "7", "--body", title]);
});

test("end to end: a read forge has no write to call, so no merge reaches gh", () => {
  const f = forge();
  assert.equal(f.mergePullRequest, undefined);
  assert.equal(calls().some((c) => c[1] === "merge" && c[2] === "8"), false);
});
