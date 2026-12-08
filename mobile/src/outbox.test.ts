/**
 * The phone never loses what the reader typed and attached (#335, #336). A
 * send empties the composer at once, and the message waits in the transcript.
 *
 * The send itself is `sendDraft` from `@covey/web`, the same code the page
 * runs, so the store's half is held here against the state the app keeps.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDrop, localMark, spliceTags, UPLOAD_WAIT_LINE, type TaggedAttachment } from "@covey/client";
import { composerKey, editSend, emptyState, outgoingLine, pendingAttachments, retrySend, sendDraft, setPendingAttachments, syncAttachments } from "@covey/web";
import { afterUpload } from "./outbox";

const M = "ws://pi:3790";
const T = "t1";
const key = composerKey(M, T);
const clip = { name: "clip.mp4", path: ".covey/threads/t1/files/clip.mp4", mimeType: "video/mp4" };

const uploaded = (): TaggedAttachment => ({ ...clip, tag: "[clip.mp4]" });

function withDraft(text: string) {
  const s = emptyState();
  s.drafts.set(key, text);
  setPendingAttachments(s, M, T, [uploaded()]);
  return s;
}

test("a send empties the composer at once, and the message waits in the transcript with its upload", async () => {
  const s = withDraft("a long message [clip.mp4]");
  const going = sendDraft(s, M, T, "a long message [clip.mp4]", () => Promise.reject(new Error("not connected")), () => {});
  assert.equal(s.drafts.has(key), false, "empty before any answer");
  assert.equal(pendingAttachments(s, M, T).length, 0);
  assert.equal(await going, "not connected");
  const m = s.outbox.of(M, T)[0]!;
  assert.equal(m.state, "waiting");
  assert.equal(localMark(m, "Tap"), "Sends when connected");
  assert.deepEqual(m.attachments.map((a) => a.path), [clip.path], "an uploaded file goes again by its path");
  assert.equal(outgoingLine(s, M, T), null);
});

test("the confirm leaves the message for the daemon's item to replace", async () => {
  const s = withDraft("see [clip.mp4]");
  assert.equal(await sendDraft(s, M, T, "see [clip.mp4]", () => Promise.resolve(), () => {}), null);
  const m = s.outbox.of(M, T)[0]!;
  assert.equal(m.state, "sent");
  assert.equal(localMark(m, "Tap"), null, "a confirmed message carries no mark");
});

test("a failure says so in a few words, and a tap sends it again", async () => {
  const s = withDraft("see [clip.mp4]");
  await sendDraft(s, M, T, "see [clip.mp4]", () => Promise.reject(new Error("thread not found")), () => {});
  const m = s.outbox.of(M, T)[0]!;
  assert.equal(localMark(m, "Tap"), "Not sent. Tap to retry");
  let paths: string[] = [];
  assert.equal(await retrySend(s, M, T, m.turnId, (_x, atts) => { paths = atts.map((a) => a.path); return Promise.resolve(); }, () => {}), null);
  assert.deepEqual(paths, [clip.path]);
});

test("Edit puts the message and its chip back above what the reader typed since", async () => {
  const s = withDraft("see [clip.mp4]");
  await sendDraft(s, M, T, "see [clip.mp4]", () => Promise.reject(new Error("busy")), () => {});
  s.drafts.set(key, "and this");
  assert.equal(editSend(s, M, T, s.outbox.of(M, T)[0]!.turnId), true);
  assert.equal(s.drafts.get(key), "see [clip.mp4]\n\nand this");
  assert.deepEqual(pendingAttachments(s, M, T).map((a) => a.tag), ["[clip.mp4]"]);
});

test("a draft typed while a send goes stays the reader's", async () => {
  const s = withDraft("first [clip.mp4]");
  let answer!: () => void;
  const going = sendDraft(s, M, T, "first [clip.mp4]", () => new Promise<void>((r) => { answer = r; }), () => {});
  s.drafts.set(key, "second");
  answer();
  await going;
  assert.equal(s.drafts.get(key), "second");
});

test("text typed during an upload keeps the attachment", () => {
  // The reader picked a video with an empty draft, then typed while it went up.
  const s = emptyState();
  const typed = "look at this";
  s.drafts.set(key, typed);
  syncAttachments(s, M, T, typed);
  // The upload lands: the store reads the draft as it is now, and the
  // composer puts the chip into the text it holds now.
  const now = s.drafts.get(key)!;
  const drop = applyDrop(now, now.length, [clip], pendingAttachments(s, M, T));
  setPendingAttachments(s, M, T, drop.attachments);
  const put = spliceTags(typed, typed.length, ["[clip.mp4]"]);
  s.drafts.set(key, put.value);
  const kept = syncAttachments(s, M, T, put.value);
  assert.ok(put.value.startsWith(typed));
  assert.deepEqual(kept.map((a) => a.tag), ["[clip.mp4]"]);
});

test("a send pressed during an upload goes when the file lands", () => {
  assert.equal(afterUpload(true, ["[clip.mp4]"], [{ tag: "[clip.mp4]" }]), "send");
  assert.equal(UPLOAD_WAIT_LINE, "Sends when the upload ends.");
});

test("a send pressed during an upload does not go without the file", () => {
  assert.equal(afterUpload(true, ["[clip.mp4]"], [{ tag: "[clip.mp4]", failed: true }]), "refuse");
  assert.equal(afterUpload(true, null, []), "refuse");
});

test("an upload nobody sent behind does nothing more", () => {
  assert.equal(afterUpload(false, ["[clip.mp4]"], [{ tag: "[clip.mp4]" }]), "none");
});

test("the attachments sent are the ones still tagged in the draft", async () => {
  const s = emptyState();
  const a: TaggedAttachment = { ...clip, tag: "[clip.mp4]" };
  s.drafts.set(key, "see [clip.mp4]");
  setPendingAttachments(s, M, T, [a]);
  let sent = 0;
  assert.equal(await sendDraft(s, M, T, "see [clip.mp4]", (_m, atts) => { sent = atts.length; return Promise.resolve(); }, () => {}), null);
  assert.equal(sent, 1);
  assert.equal(s.drafts.has(key), false);
});
