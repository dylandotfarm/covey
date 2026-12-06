/**
 * A send keeps its draft until the daemon confirms it (#335). The page and the
 * phone both send through `sendDraft`, so this holds both.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TaggedAttachment } from "@covey/client";
import type { Attachment } from "@covey/protocol";
import { composerKey, draftEdited, takeDraft, emptyState, isSending, outgoingLine, pendingAttachments, refuseSend, sendDraft, setPendingAttachments } from "./state.js";

const M = "ws://pi:3790";
const T = "t1";
const key = composerKey(M, T);
const shot: TaggedAttachment = { name: "shot.png", path: "shot.png", mimeType: "image/png", data: "aGk=", tag: "[shot.png]" };

function withDraft(text: string, atts: TaggedAttachment[] = []) {
  const s = emptyState();
  s.drafts.set(key, text);
  setPendingAttachments(s, M, T, atts);
  return s;
}

test("a send with no connection keeps the draft and its attachments, and says so in one line", async () => {
  const s = withDraft("a long message [shot.png]", [shot]);
  const ok = await sendDraft(s, M, T, "a long message [shot.png]", () => { throw new Error("not connected"); }, () => {});
  assert.equal(ok, false);
  assert.equal(s.drafts.get(key), "a long message [shot.png]");
  assert.deepEqual(pendingAttachments(s, M, T).map((a) => a.tag), ["[shot.png]"]);
  assert.equal(outgoingLine(s, M, T), "Not sent: not connected. Your message is still here.");
});

test("a send says it is going until the daemon answers, and only then empties the composer", async () => {
  const s = withDraft("hello [shot.png]", [shot]);
  let answer!: () => void;
  let sent: Attachment[] = [];
  const going = sendDraft(s, M, T, "hello [shot.png]", (atts) => { sent = atts; return new Promise<void>((r) => { answer = r; }); }, () => {});
  assert.ok(isSending(s, M, T));
  assert.equal(outgoingLine(s, M, T), "Sending…");
  assert.equal(s.drafts.get(key), "hello [shot.png]");
  assert.deepEqual(sent.map((a) => a.name), ["shot.png"]);
  // A second press while the first is in flight sends nothing.
  assert.equal(await sendDraft(s, M, T, "hello [shot.png]", () => { throw new Error("twice"); }, () => {}), false);
  const rev = s.draftRev;
  answer();
  assert.equal(await going, true);
  assert.equal(s.drafts.has(key), false);
  assert.deepEqual(pendingAttachments(s, M, T), []);
  assert.equal(outgoingLine(s, M, T), null);
  assert.equal(s.draftRev, rev + 1);
});

test("what the reader typed while the send was in flight stays in the composer", async () => {
  const s = withDraft("first");
  let answer!: () => void;
  const going = sendDraft(s, M, T, "first", () => new Promise<void>((r) => { answer = r; }), () => {});
  s.drafts.set(key, "first\nsecond");
  answer();
  await going;
  assert.equal(s.drafts.get(key), "second");
});

test("an answer that did not come is not called unsent", async () => {
  const s = withDraft("hi");
  await sendDraft(s, M, T, "hi", () => Promise.reject(new Error("disconnected")), () => {});
  assert.equal(outgoingLine(s, M, T), "Not confirmed: disconnected. Your message is still here.");
  assert.equal(s.drafts.get(key), "hi");
});

test("a send refused during an upload keeps the draft, and the line goes when the draft is empty", () => {
  const s = withDraft("hi");
  refuseSend(s, M, T, "a file is still uploading");
  assert.equal(outgoingLine(s, M, T), "Not sent: a file is still uploading. Your message is still here.");
  assert.equal(draftEdited(s, M, T, "hi there"), false);
  assert.equal(draftEdited(s, M, T, ""), true);
  assert.equal(outgoingLine(s, M, T), null);
});

test("a `/clear` or a `!` command that covey ran empties the composer, and the composer is told", () => {
  const s = withDraft("!pnpm test", [shot]);
  refuseSend(s, M, T, "not connected");
  const rev = s.draftRev;
  takeDraft(s, M, T);
  assert.equal(s.drafts.has(key), false);
  assert.deepEqual(pendingAttachments(s, M, T), []);
  assert.equal(outgoingLine(s, M, T), null);
  assert.equal(s.draftRev, rev + 1);
});
