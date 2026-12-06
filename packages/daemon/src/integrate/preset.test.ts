import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { presetForge, VerbFailed, type Preset, type RunCommand } from "./preset.js";
import { UploadRefused } from "./forge.js";
import { CommandFailed } from "../extensionCommand.js";
import { signComment } from "./sign.js";
import { READ_VERBS, VERB_NAMES, WRITE_VERBS } from "./verbs.js";

const PR = {
  number: 7, url: "https://github.com/o/r/pull/7", title: "t", author: "a", headRefName: "b", baseRefName: "main", headRefOid: "x", state: "OPEN",
  isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "", additions: 1, deletions: 0, files: ["a.ts"],
  checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: [], comments: [],
};

/** A preset that gives every verb, run by a function that answers from a table and remembers what it was asked. */
function fake(answers: Record<string, unknown | Error>) {
  const calls: { verb: string; input: Record<string, unknown>; argv: string[]; cwd: string }[] = [];
  const run: RunCommand = async (spec) => {
    const input = JSON.parse(spec.stdin) as { verb: string };
    calls.push({ verb: input.verb, input, argv: spec.argv, cwd: spec.cwd });
    const a = answers[input.verb];
    if (a instanceof Error) throw a;
    return { stdout: typeof a === "string" ? a : JSON.stringify(a), ms: 1 };
  };
  const verbs: Preset["verbs"] = Object.fromEntries(VERB_NAMES.map((v) => [v, ["fake", v]]));
  const preset: Preset = { name: "fake", kind: "github", source: "extension", verbs, env: {} };
  return { calls, run, preset };
}

test("the verb list says which verbs write, and covey owns that and not the preset", () => {
  assert.deepEqual(WRITE_VERBS.sort(), ["close", "comment", "createPullRequest", "merge", "reopen", "review", "upload"]);
  assert.ok(READ_VERBS.includes("pullRequest") && !READ_VERBS.includes("merge"));
});

test("a read gives the checked facts, and the input is JSON on stdin in the checkout", async () => {
  const f = fake({ pullRequestByNumber: PR });
  const forge = presetForge({ cwd: "/work/tree" }, f.preset, f.run);
  const pr = await forge.pullRequestByNumber(7);
  assert.equal(pr?.number, 7);
  assert.deepEqual(f.calls[0], { verb: "pullRequestByNumber", input: { verb: "pullRequestByNumber", number: 7 }, argv: ["fake", "pullRequestByNumber"], cwd: "/work/tree" });
});

test("a wrong answer fails with the verb and the field, and no empty facts reach the watch", async () => {
  const bad = { ...PR, checks: [{ name: 5 }] };
  const forge = presetForge({ cwd: "." }, fake({ pullRequestByNumber: bad }).preset, fake({ pullRequestByNumber: bad }).run);
  await assert.rejects(forge.pullRequestByNumber(7), /the forge verb `pullRequestByNumber` of fake failed: answer\.checks\[0\]\.name: expected a string, got the number 5/);
  const missing = { ...PR } as Record<string, unknown>;
  delete missing.reviews;
  const f2 = fake({ pullRequestByNumber: missing });
  await assert.rejects(presetForge({ cwd: "." }, f2.preset, f2.run).pullRequestByNumber(7), /answer\.reviews: the field is missing/);
});

test("null is an answer, and a failing command is not null", async () => {
  const f = fake({ pullRequest: null, issue: new Error("gh is not logged in") });
  const forge = presetForge({ cwd: "." }, f.preset, f.run);
  assert.equal(await forge.pullRequest("b"), null);
  await assert.rejects(forge.issue(1), (e) => e instanceof VerbFailed && /gh is not logged in/.test(e.message));
});

test("the secrets a preset was given never come back in its failure or its answer", async () => {
  const secret = "s3cr3t-forge-token-value";
  const f = fake({ pullRequestByNumber: { ...PR, title: `title ${secret}` }, issue: new CommandFailed(`auth failed for ${secret}`), pullRequest: { ...PR, mergeable: secret } });
  f.preset.env = { FORGE_TOKEN: secret };
  const forge = presetForge({ cwd: "." }, f.preset, f.run);
  assert.equal((await forge.pullRequestByNumber(7))?.title, "title [secret]");
  await assert.rejects(forge.issue(1), (e) => e instanceof VerbFailed && !e.message.includes(secret) && /auth failed for \[secret\]/.test(e.message));
  await assert.rejects(forge.pullRequest("b"), (e) => e instanceof VerbFailed && !e.message.includes(secret) && /answer\.mergeable/.test(e.message));
});

test("a verb the preset does not give is refused by name", async () => {
  const f = fake({});
  delete f.preset.verbs.upload;
  const forge = presetForge({ cwd: ".", allowAttach: true }, f.preset, f.run);
  await assert.rejects(forge.uploadAttachment!({ name: "a.png", contentType: "image/png", bytes: Buffer.from("x") }), /this forge has no `upload`/);
  assert.equal(f.calls.length, 0);
});

test("a write is built into the forge only when the act was asked for", () => {
  const f = fake({});
  const none = presetForge({ cwd: "." }, f.preset, f.run);
  for (const w of ["mergePullRequest", "createPullRequest", "uploadAttachment", "commentPullRequest", "commentIssue", "reviewPullRequest", "closeItem", "reopenItem"] as const) assert.equal(none[w], undefined, w);
  assert.equal(typeof presetForge({ cwd: ".", allowMerge: true }, f.preset, f.run).mergePullRequest, "function");
  const merger = presetForge({ cwd: ".", allowMerge: true }, f.preset, f.run);
  assert.equal(merger.closeItem, undefined, "one flag, one act");
});

test("a merge sends the number and the method, and no more", async () => {
  const f = fake({ merge: {} });
  await presetForge({ cwd: ".", allowMerge: true }, f.preset, f.run).mergePullRequest!(7, "squash");
  assert.deepEqual(f.calls[0]!.input, { verb: "merge", number: 7, method: "squash" });
});

test("a comment on an issue and on a pull request are one verb with a kind", async () => {
  const f = fake({ comment: { url: "https://x/1" } });
  const forge = presetForge({ cwd: ".", allowComment: true }, f.preset, f.run);
  await forge.commentPullRequest!(3, "hi");
  await forge.commentIssue!(4, "yo");
  assert.deepEqual(f.calls.map((c) => c.input), [{ verb: "comment", number: 3, kind: "pull", body: "hi" }, { verb: "comment", number: 4, kind: "issue", body: "yo" }]);
});

test("an upload gives the command a file and removes it afterwards, and a refusal keeps its status and body", async () => {
  let seen = "";
  let path = "";
  const f = fake({});
  const run: RunCommand = async (spec) => {
    const i = JSON.parse(spec.stdin) as { path: string; name: string };
    path = i.path;
    seen = readFileSync(i.path, "utf8");
    return { stdout: JSON.stringify(i.name === "bad.png" ? { refused: { status: 422, body: "no" } } : { url: "https://github.com/user-attachments/assets/1" }), ms: 1 };
  };
  const forge = presetForge({ cwd: ".", allowAttach: true }, f.preset, run);
  assert.deepEqual(await forge.uploadAttachment!({ name: "a.png", contentType: "image/png", bytes: Buffer.from("PNG") }), { url: "https://github.com/user-attachments/assets/1" });
  assert.equal(seen, "PNG");
  assert.equal(existsSync(path), false, "the copy of the bytes is gone");
  await assert.rejects(forge.uploadAttachment!({ name: "bad.png", contentType: "image/png", bytes: Buffer.from("x") }), (e) => e instanceof UploadRefused && e.status === 422 && e.body === "no");
});

test("a pull request is not pushed for a forge that cannot open it", async () => {
  const f = fake({});
  delete f.preset.verbs.createPullRequest;
  const forge = presetForge({ cwd: "/nowhere/at/all", allowCreate: true }, f.preset, f.run);
  await assert.rejects(forge.createPullRequest!({ branch: "b", base: "main", title: "t", body: "", draft: false }), /this forge has no `createPullRequest`/);
});

test("an item view joins the verb with the viewer, the time, the summary of the checks and the unsigned comments", async () => {
  const item = {
    kind: "pull", number: 7, title: "t", url: "u", author: "a", body: "", createdAt: null, closedAt: null, labels: [], state: "OPEN", isDraft: false,
    headRefName: "b", baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "", additions: 0, deletions: 0, files: [],
    checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z" }],
    comments: [{ author: "a", body: signComment("hello", "abc"), createdAt: null, url: null }], reviews: [], mergedAt: null,
  };
  const f = fake({ pullRequestItem: item, viewer: JSON.stringify("dylan") });
  const got = await presetForge({ cwd: "." }, f.preset, f.run).pullRequestItem(7);
  assert.equal(got?.viewer, "dylan");
  assert.equal(got?.checks[0]?.state, "success");
  assert.ok(got?.readAt);
  assert.equal(got!.comments[0]!.body, "hello");
});

test("a run's issues come one verb at a time, and one bad number does not cost the rest", async () => {
  const good = (n: number) => ({ number: n, title: `i${n}`, url: "u", state: "OPEN", labels: [] });
  const run: RunCommand = async (spec) => {
    const { number } = JSON.parse(spec.stdin) as { number: number };
    if (number === 2) throw new Error("not found");
    return { stdout: JSON.stringify(good(number)), ms: 1 };
  };
  const r = await presetForge({ cwd: "." }, fake({}).preset, run).runIssues([3, 2, 1]);
  assert.deepEqual(r.issues.map((i) => i.number), [1, 3]);
  assert.match(r.error ?? "", /#2: .*not found/);
});

test("a preset that may not run fails every verb with its own sentence", async () => {
  const f = fake({});
  const refused: Preset = { ...f.preset, refused: "the forge preset mine is suspended: forge/x.mjs changed" };
  await assert.rejects(presetForge({ cwd: "." }, refused, f.run).pullRequest("b"), /mine is suspended: forge\/x\.mjs changed/);
  assert.equal(f.calls.length, 0);
});

test("the upload runs with its own long limit, and a read keeps the runner's own", async () => {
  const limits: Record<string, number | undefined> = {};
  const run: RunCommand = async (spec) => {
    const { verb } = JSON.parse(spec.stdin) as { verb: string };
    limits[verb] = spec.timeoutMs;
    return { stdout: verb === "upload" ? '{"url":"https://github.com/user-attachments/assets/1"}' : "null", ms: 1 };
  };
  const forge = presetForge({ cwd: ".", allowAttach: true }, fake({}).preset, run);
  await forge.uploadAttachment!({ name: "a.mp4", contentType: "video/mp4", bytes: Buffer.from("x") });
  await forge.pullRequest("b");
  assert.ok(limits.upload! >= 5 * 60_000);
  assert.equal(limits.pullRequest, undefined);
});
