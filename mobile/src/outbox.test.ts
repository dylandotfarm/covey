/**
 * The phone's composer keeps what the reader typed and attached (#335, #336).
 *
 * The send itself is `sendDraft` from `@covey/web`, the same code the page
 * runs, so the store's half is held here against the state the app keeps.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDrop, spliceTags, UPLOAD_WAIT_LINE, type TaggedAttachment } from "@covey/client";
import { composerKey, emptyState, outgoingLine, pendingAttachments, sendDraft, setPendingAttachments, syncAttachments } from "@covey/web";
import { afterUpload } from "./outbox";

const M = "ws://pi:3790";
const T = "t1";
const key = composerKey(M, T);
const clip = { name: "clip.mp4", path: ".covey/threads/t1/files/clip.mp4", mimeType: "video/mp4" };

test("a send with no connection keeps the draft and the attachment", async () => {
  const s = emptyState();
  s.drafts.set(key, "a long message [clip.mp4]");
  setPendingAttachments(s, M, T, [{ ...clip, tag: "[clip.mp4]" }]);
  const ok = await sendDraft(s, M, T, "a long message [clip.mp4]", () => Promise.reject(new Error("not connected")), () => {});
  assert.equal(ok, false);
  assert.equal(s.drafts.get(key), "a long message [clip.mp4]");
  assert.equal(pendingAttachments(s, M, T).length, 1);
  assert.equal(outgoingLine(s, M, T), "Not sent: not connected. Your message is still here.");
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
  assert.equal(await sendDraft(s, M, T, "see [clip.mp4]", (atts) => { sent = atts.length; return Promise.resolve(); }, () => {}), true);
  assert.equal(sent, 1);
  assert.equal(s.drafts.has(key), false);
});
