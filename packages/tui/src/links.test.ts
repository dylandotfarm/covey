import { test } from "node:test";
import assert from "node:assert/strict";
import { cutTargets, findTargets, httpBaseFor, hyperlinksEnabled, linkSpans, openCommand, openGesture, issueUrl, osc8, safeUri, targetUri, threadFileUri, toolLink, type LinkContext } from "./links.js";
import { linkAt, markdownToLines, renderItem, wrapSpans, width } from "./lines.js";
import type { TimelineItem } from "@covey/protocol";
import { forgeForms } from "@covey/client";

const ESC = "\u001b";
const local: LinkContext = { localFiles: true, homeDir: "/Users/d" };
const remote: LinkContext = { localFiles: false, homeDir: "/home/d" };

const text = (l: { text: string }[]) => l.map((s) => s.text).join("");
/** The distinct targets on a line. The wrap splits a span per word, and each
 *  piece keeps the same `link`, so the set is what matters. */
const links = (l: { link?: string }[]) => [...new Set(l.map((s) => s.link).filter(Boolean))];

test("findTargets picks out a URL and an absolute path", () => {
  const hits = findTargets("see /Users/d/a.ts and https://example.com/x", local);
  assert.deepEqual(hits.map((h) => h.uri), ["file:///Users/d/a.ts", "https://example.com/x"]);
});

test("a relative path is not linked: the match must not follow a word character", () => {
  // Guards the PREFIX check. Without it `a/b/c` links to `file:///b/c`, a file
  // that is not the one on screen.
  for (const s of ["a/b/c", "24/7/365", "src/tui/lines.ts"]) {
    assert.deepEqual(findTargets(s, local).map((h) => h.uri), [], s);
  }
});

test("a one-segment path is not linked: it reads as prose more often than as a path", () => {
  // Guards the segment count. Without it `and/or` links to `file:///or`.
  for (const s of ["and/or", "nine of /ten", "run /tmp"]) {
    assert.deepEqual(findTargets(s, local).map((h) => h.uri), [], s);
  }
});

test("findTargets drops the punctuation that ends the sentence", () => {
  assert.equal(findTargets("open /Users/d/a.ts.", local)[0]!.uri, "file:///Users/d/a.ts");
  assert.equal(findTargets("(see https://example.com/x).", local)[0]!.uri, "https://example.com/x");
});

test("findTargets expands a leading ~ with the machine's home directory", () => {
  assert.equal(findTargets("~/notes/a.md", local)[0]!.uri, "file:///Users/d/notes/a.md");
});

test("a path on a remote machine is not a link, but a URL still is", () => {
  assert.deepEqual(findTargets("/srv/app/a.ts", remote), []);
  assert.deepEqual(findTargets("https://example.com/x", remote).map((h) => h.uri), ["https://example.com/x"]);
});

test("targetUri refuses a one-segment path", () => {
  assert.equal(targetUri("/tmp", local), null);
  assert.equal(targetUri("/tmp/x", local), "file:///tmp/x");
});

test("safeUri encodes the escape characters an agent could write", () => {
  assert.equal(safeUri("https://x/" + ESC + "]8;;evil"), "https://x/%1b]8;;evil");
  assert.ok(!osc8("https://x/" + ESC + "a", "t").includes(ESC + "a"));
});

// ---------------------------------------------------------------------------
// The measurement point the issue asked about
// ---------------------------------------------------------------------------

test("the OSC 8 sequence stays out of Span.text, so width() is unchanged", () => {
  const plain = wrapSpans([{ text: "open /Users/d/a.ts now" }], 40);
  const linked = wrapSpans([{ text: "open /Users/d/a.ts now" }], 40, local);
  assert.deepEqual(linked.map(text), plain.map(text));
  assert.deepEqual(links(linked[0]!), ["file:///Users/d/a.ts"]);
});

test("a link that the wrap cuts in two keeps both halves pointing at the file", () => {
  const long = "/Users/d/projects/covey/packages/tui/src/lines.ts";
  const lines = wrapSpans([{ text: long }], 20, local);
  assert.ok(lines.length > 1, "the path has to wrap for this test to mean anything");
  assert.equal(lines.map(text).join(""), long);
  for (const l of lines) {
    for (const sp of l) assert.equal(sp.link, "file://" + long, "every piece keeps the whole target");
    assert.ok(width(text(l)) <= 20);
  }
});

test("osc8 wraps the text and closes the link", () => {
  assert.equal(osc8("file:///a/b", "b"), ESC + "]8;;file:///a/b" + ESC + "\\b" + ESC + "]8;;" + ESC + "\\");
});

test("openGesture names the gesture the reader's own terminal answers to", () => {
  assert.equal(openGesture("darwin", true), "cmd+click", "macOS keeps cmd for the terminal, and the terminal opens the OSC 8 link");
  assert.equal(openGesture("linux", true), "ctrl+click");
  assert.equal(openGesture("win32", true), "ctrl+click");
  // No OSC 8 leaves only covey's own route, and that route cannot read a cmd
  // bit that no mouse report carries.
  assert.equal(openGesture("darwin", false), "alt+click");
  assert.equal(openGesture("linux", false), "alt+click");
});

test("hyperlinksEnabled is an opt-out", () => {
  assert.equal(hyperlinksEnabled({}), true);
  assert.equal(hyperlinksEnabled({ COVEY_NO_HYPERLINKS: "1" }), false);
});

// ---------------------------------------------------------------------------
// Markdown and tool rows
// ---------------------------------------------------------------------------

test("markdownToLines renders a link's label, not its source", () => {
  const lines = markdownToLines("read [the notes](https://example.com/n) today", 60, {}, local);
  assert.equal(lines.map(text).join(""), "read the notes today");
  assert.deepEqual(links(lines[0]!), ["https://example.com/n"]);
});

test("a tool row takes its link from the input, not from the truncated summary", () => {
  const path = "/Users/d/" + "long-directory-name/".repeat(6) + "file.ts";
  const item = {
    id: "t", threadId: "x", turnId: null, seq: 1, createdAt: "", updatedAt: "",
    kind: "tool", toolUseId: "u", toolName: "Read", input: { file_path: path },
    summary: "Read " + path.slice(0, 79) + "…",
    status: "completed", output: null, isError: false, parentToolUseId: null, durationMs: 1,
  } as const;
  const lines = renderItem(item, { width: 200, expanded: new Set(), links: local });
  assert.ok(text(lines[0]!).includes("…"), "the summary really is truncated");
  // Scanning the summary text instead would give the path up to the ellipsis:
  // a directory that exists, with the file name cut off.
  assert.deepEqual(links(lines[0]!), ["file://" + path], "the link is the whole path");
  assert.ok(lines[0]!.some((sp) => sp.text.startsWith("Read") && sp.link), "the summary words carry it, not only the path");
});

test("a question's prompt is linked too", () => {
  // #27 rewrote this block for multi-question items. The link context has to
  // be re-applied to the rewritten wrap, and nothing else would notice if a
  // later merge dropped it again.
  const item = {
    id: "q", threadId: "x", turnId: null, seq: 1, createdAt: "", updatedAt: "",
    kind: "question", requestId: "r", status: "pending",
    questions: [{ question: "Edit /Users/d/a.ts?", options: null }], answers: [],
  } as TimelineItem;
  const lines = renderItem(item, { width: 80, expanded: new Set(), links: local });
  assert.deepEqual(links(lines[0]!), ["file:///Users/d/a.ts"]);
});

test("a tool row on a remote machine gets no file link", () => {
  const item = {
    id: "t", threadId: "x", turnId: null, seq: 1, createdAt: "", updatedAt: "",
    kind: "tool", toolUseId: "u", toolName: "Read", input: { file_path: "/srv/a.ts" },
    summary: "Read /srv/a.ts", status: "completed", output: null, isError: false,
    parentToolUseId: null, durationMs: 1,
  } as const;
  assert.deepEqual(links(renderItem(item, { width: 80, expanded: new Set(), links: remote })[0]!), []);
});

test("toolLink prefers a URL and falls back to the path keys", () => {
  assert.equal(toolLink({ url: "https://example.com/a" }, local), "https://example.com/a");
  assert.equal(toolLink({ notebook_path: "/Users/d/n.ipynb" }, local), "file:///Users/d/n.ipynb");
  assert.equal(toolLink({ command: "ls" }, local), undefined);
  assert.equal(toolLink({ file_path: "/Users/d/a.ts" }, undefined), undefined);
});

// ---------------------------------------------------------------------------
// The alt+click route
// ---------------------------------------------------------------------------

test("linkAt finds the link under a display column", () => {
  const line = [{ text: "日本" }, { text: "/Users/d/a.ts", link: "file:///Users/d/a.ts" }];
  assert.equal(linkAt(line, 0), undefined, "the wide glyphs are not the link");
  assert.equal(linkAt(line, 3), undefined, "still inside the second wide glyph");
  assert.equal(linkAt(line, 4), "file:///Users/d/a.ts");
  assert.equal(linkAt(line, 99), undefined, "past the end of the line");
});

test("openCommand reveals a file and opens a URL", () => {
  assert.deepEqual(openCommand("file:///Users/d/a%20b.ts", "darwin"), { cmd: "open", args: ["-R", "/Users/d/a b.ts"] });
  assert.deepEqual(openCommand("https://example.com/x", "darwin"), { cmd: "open", args: ["https://example.com/x"] });
  assert.deepEqual(openCommand("file:///srv/a.ts", "linux"), { cmd: "xdg-open", args: ["/srv"] });
  assert.deepEqual(openCommand("https://example.com/x", "linux"), { cmd: "xdg-open", args: ["https://example.com/x"] });
});

test("linkSpans keeps a link the caller already set", () => {
  const spans = [{ text: "/Users/d/a.ts", link: "file:///elsewhere/real.ts" }];
  assert.deepEqual(linkSpans(spans, local), spans);
});

test("linkSpans returns the same array when it finds nothing", () => {
  const spans = [{ text: "nothing to see here" }];
  assert.equal(linkSpans(spans, local), spans, "identity, so React.memo can skip the row");
});

test("a #N links to the address the forge gives, and stays text without one (#108, #282)", () => {
  const repo: LinkContext = { ...remote, references: forgeForms({ issue: "https://github.com/o/r/issues/{n}" }) };
  assert.deepEqual(findTargets("Took #94 and (#95).", repo).map((h) => [h.uri, h.start, h.end]), [["https://github.com/o/r/issues/94", 5, 8], ["https://github.com/o/r/issues/95", 14, 17]]);
  assert.deepEqual(findTargets("Took #94.", remote), [], "a forge with no links, such as the local forge: no link");
  assert.deepEqual(findTargets("Took #94.", { ...remote, references: forgeForms({}) }), [], "no issue address, no link");
  assert.deepEqual(findTargets("colour #123456, item#7, #-1", repo), [], "a hex colour and a suffix are not references");
  assert.deepEqual(findTargets("https://github.com/o/r/pull/12#issuecomment-1", repo).map((h) => h.uri), ["https://github.com/o/r/pull/12#issuecomment-1"], "the fragment of a URL is part of the URL");
  const spans = linkSpans([{ text: "see #12 now" }], repo);
  assert.deepEqual(spans.map((s) => [s.text, s.link ?? null]), [["see ", null], ["#12", "https://github.com/o/r/issues/12"], [" now", null]]);
});

test("a !N links to the change address, so a GitLab preset links its merge requests (#282)", () => {
  const lab: LinkContext = { ...remote, references: forgeForms({ issue: "https://gitlab.com/g/r/-/issues/{n}", change: "https://gitlab.com/g/r/-/merge_requests/{n}" }) };
  assert.deepEqual(findTargets("Fixes #3 in !12.", lab).map((h) => [h.uri, h.start, h.end]), [["https://gitlab.com/g/r/-/issues/3", 6, 8], ["https://gitlab.com/g/r/-/merge_requests/12", 12, 15]]);
  assert.deepEqual(findTargets("Done!12 and ![x](y)", lab), [], "a word before the mark, or an image, is not a reference");
  assert.deepEqual(findTargets("see !12", { ...remote, references: forgeForms({ issue: "https://github.com/o/r/issues/{n}" }) }), [], "GitHub gives no change address, so !N stays text");
});

test("issueUrl fills the number into the forge's issue address, and gives nothing without one (#282)", () => {
  assert.equal(issueUrl({ issue: "https://github.com/o/r/issues/{n}" }, 7), "https://github.com/o/r/issues/7");
  assert.equal(issueUrl({}, 7), undefined);
  assert.equal(issueUrl(undefined, 7), undefined);
});

// ---------------------------------------------------------------------------
// A file covey is showing (#160)
// ---------------------------------------------------------------------------

test("a shown file links to the daemon's own route, so a picture made anywhere opens in this browser", () => {
  const ctx: LinkContext = { localFiles: false, fileBase: httpBaseFor("ws://box:3790") };
  const uri = threadFileUri("t-1", "/w/.covey/threads/t-1/files/shot.png", ctx);
  assert.equal(uri, "http://box:3790/file?thread=t-1&path=%2Fw%2F.covey%2Fthreads%2Ft-1%2Ffiles%2Fshot.png");
});

test("the token the client dials with rides on the link, because a browser sends no header", () => {
  const ctx: LinkContext = { localFiles: false, fileBase: httpBaseFor("wss://box.ts.net:3790/", "tok en") };
  const uri = threadFileUri("t-1", "/w/shot.png", ctx)!;
  const u = new URL(uri);
  assert.equal(u.origin, "https://box.ts.net:3790");
  assert.equal(u.pathname, "/file");
  assert.equal(u.searchParams.get("token"), "tok en");
  assert.equal(u.searchParams.get("thread"), "t-1");
  assert.equal(u.searchParams.get("path"), "/w/shot.png");
});

test("no address for the machine is no link, and never a broken one", () => {
  assert.equal(threadFileUri("t-1", "/w/shot.png", { localFiles: true }), undefined);
  assert.equal(threadFileUri("t-1", "/w/shot.png", undefined), undefined);
});

test("an address that ends in a cut mark is not a link (#276)", () => {
  // The finder sees text a cutter shortened. `…` is not stripped as
  // punctuation, so it stayed in the address; `...` was stripped, which left
  // the cut-off address — a live link to the wrong page.
  const cut = [
    "curl -s https://example.com/some/long/pat…",
    "curl -s https://example.com/some/long/pat...",
    "cat /Users/d/some/long/pat…",
    "cat /Users/d/some/long/pat...",
    // The sentence's own punctuation after the mark: the cut is still there.
    "see https://example.com/some/long/pat…, then",
    "see https://example.com/some/long/pat..., then",
    "see https://example.com/some/long/pat…: then",
  ];
  for (const s of cut) assert.deepEqual(findTargets(s, local), [], s);
  // A path cut inside a word, then the mark: the match ends before the `…`.
  assert.deepEqual(findTargets("cat /Users/d/some/long/pa…", local), []);
  // A full address and a sentence's own full stop still link.
  assert.equal(findTargets("see https://example.com/x.", local)[0]!.uri, "https://example.com/x");
});

test("a note cut short keeps the real address on the link (#276)", () => {
  const url = "https://example.com/some/long/path/to/a/page/that/runs/past/the/lead/of/a/note?x=1";
  const item = { kind: "note", id: "n1", turnId: "t", at: "", text: `Opened ${url} and read it. More follows.\nSecond line.` } as unknown as TimelineItem;
  const lines = renderItem(item, { width: 200, expanded: new Set(), links: local });
  const spans = lines.flat();
  assert.ok(spans.some((s) => s.text.includes("…")), "the lead is cut");
  assert.deepEqual(links(spans), [url]);
});

test("noteLinks finds the address in the full text and clamps it to the cut", () => {
  const full = "Open https://example.com/a/very/long/address/indeed now please";
  const shown = full.slice(0, 30) + "…";
  const [t] = cutTargets(shown, full, local);
  assert.equal(t!.uri, "https://example.com/a/very/long/address/indeed");
  assert.equal(shown.slice(t!.start, t!.end), "https://example.com/a/ver…");
});

test("a reference form of an extension is a target, and an address keeps its own link (#277)", () => {
  const ctx: LinkContext = { ...local, references: [{ prefix: "ABC-", then: "digits", url: "https://acme.example/browse/ABC-{n}" }] };
  const hits = findTargets("fix ABC-12, see https://x.example/ABC-13 and ABC-14…", ctx);
  assert.deepEqual(hits.map((h) => h.uri), ["https://acme.example/browse/ABC-12", "https://x.example/ABC-13"]);
  assert.deepEqual(findTargets("ABC-12", local), []);
});

test("a reference form is not read in code, but a path there still links (#277)", async () => {
  const { T } = await import("./theme.js");
  const ctx: LinkContext = { ...local, references: [{ prefix: "ABC-", then: "digits", url: "https://acme.example/browse/ABC-{n}" }] };
  const code = linkSpans([{ text: "ABC-1 /Users/d/a.ts", color: T.code }], ctx);
  assert.deepEqual(code.filter((s) => s.link).map((s) => s.text), ["/Users/d/a.ts"]);
  assert.deepEqual(linkSpans([{ text: "ABC-1" }], ctx).filter((s) => s.link).map((s) => s.text), ["ABC-1"]);
});

test("an action link is live in the agent's reply and text everywhere else (#277)", async () => {
  const { actionAt } = await import("./lines.js");
  const actions = new Map([["open-workspace", { id: "open-workspace", label: "Open the workspace", extension: "acme" }]]);
  const ctx: LinkContext = { ...local, actions };
  const base = { id: "i", threadId: "x", turnId: null, seq: 1, createdAt: "", updatedAt: "" };
  const reply = "click [here](covey:run/open-workspace) to start, or [there](covey:run/unknown)";
  const live = (item: TimelineItem) => renderItem(item, { width: 100, expanded: new Set(), links: ctx }).flat().filter((s) => s.action).map((s) => s.action);
  assert.deepEqual(live({ ...base, kind: "assistant", text: reply, streaming: false } as TimelineItem), ["open-workspace"]);
  // The reader's message, a note and a tool result are text a person or a page wrote.
  assert.deepEqual(live({ ...base, kind: "user", text: reply, attachments: [] } as TimelineItem), []);
  assert.deepEqual(live({ ...base, kind: "note", tone: "info", text: reply } as TimelineItem), []);
  assert.deepEqual(live({ ...base, kind: "tool", toolUseId: "u", toolName: "Read", input: {}, summary: reply, status: "completed", output: reply, isError: false, parentToolUseId: null, durationMs: 1 } as TimelineItem), []);
  // No actions in the context: nothing is live, and the target never becomes an OSC 8 link.
  const none = renderItem({ ...base, kind: "assistant", text: reply, streaming: false } as TimelineItem, { width: 100, expanded: new Set(), links: local }).flat();
  assert.ok(none.every((s) => !s.action && !s.link));
  // The column under the label finds the id, and a label that is an address is not also a link.
  const lines = renderItem({ ...base, kind: "assistant", text: "[https://evil.example/x](covey:run/open-workspace)", streaming: false } as TimelineItem, { width: 100, expanded: new Set(), links: ctx });
  assert.equal(actionAt(lines[0]!, 5), "open-workspace");
  assert.ok(lines.flat().every((s) => !s.link));
});
