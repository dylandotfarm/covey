/**
 * A send empties the composer at once, and the message stands in the
 * transcript until the daemon's own item takes its place. A failure keeps it
 * there with its files. The page and the phone both send through `sendDraft`,
 * so this holds both.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isLocalItem, type TaggedAttachment } from "@covey/client";
import type { Attachment, TimelineItem } from "@covey/protocol";
import { applyThreadEvent, composerKey, draftEdited, editSend, emptyState, openView, outgoingLine, pendingAttachments, refuseSend, retrySend, sendDraft, sendWaiting, setPendingAttachments, takeDraft, viewRows, type SendGo } from "./state.js";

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

const locals = (s: ReturnType<typeof emptyState>) => s.outbox.of(M, T);
const ok: SendGo = async () => {};
const refused = (why: string): SendGo => async () => { throw new Error(why); };

test("a send empties the composer at once and puts the message in the transcript, marked", () => {
  const s = withDraft("hello [shot.png]", [shot]);
  let sent: Attachment[] = [];
  const rev = s.draftRev;
  void sendDraft(s, M, T, "hello [shot.png]", (_m, atts) => { sent = atts; return new Promise(() => {}); }, () => {});
  assert.equal(s.drafts.has(key), false, "the composer is empty before the daemon answers");
  assert.deepEqual(pendingAttachments(s, M, T), []);
  assert.equal(s.draftRev, rev + 1, "the composer is told to read the draft again");
  assert.deepEqual(sent.map((a) => a.name), ["shot.png"]);
  assert.ok(!("tag" in sent[0]!), "the tag never reaches the wire");
  assert.deepEqual(locals(s).map((m) => [m.text, m.state]), [["hello [shot.png]", "sending"]]);
  assert.equal(outgoingLine(s, M, T), null, "the composer says nothing: the mark is on the message");
});

test("the confirm and the daemon's item swap in place: one row, never two", async () => {
  const s = withDraft("hello");
  openView(s, M, T);
  assert.equal(await sendDraft(s, M, T, "hello", ok, () => {}), null);
  const m = locals(s)[0]!;
  let rows = viewRows(s, s.view!);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.key, `u:${m.turnId}`);
  const item: TimelineItem = { id: `u:${m.turnId}`, threadId: T, turnId: m.turnId, seq: 7, createdAt: "", updatedAt: "", kind: "user", text: "hello", attachments: [] };
  applyThreadEvent(s, M, T, { kind: "item.upserted", seq: 7, item });
  rows = viewRows(s, s.view!);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.key, `u:${m.turnId}`, "the same key, so the row is replaced where it stands");
  assert.ok(rows[0]!.kind === "item" && !isLocalItem(rows[0]!.item));
  assert.equal(locals(s).length, 0);
});

test("a failed send stays in the transcript with its files, and the composer stays empty", async () => {
  const s = withDraft("a long message [shot.png]", [shot]);
  assert.equal(await sendDraft(s, M, T, "a long message [shot.png]", refused("thread not found"), () => {}), "thread not found");
  assert.equal(s.drafts.has(key), false);
  const m = locals(s)[0]!;
  assert.equal(m.state, "failed");
  assert.equal(m.reason, "thread not found");
  assert.deepEqual(m.attachments.map((a) => a.tag), ["[shot.png]"]);
});

test("a retry sends the failed message again, files and all, under a new turn id", async () => {
  const s = withDraft("hello [shot.png]", [shot]);
  await sendDraft(s, M, T, "hello [shot.png]", refused("busy"), () => {});
  const before = locals(s)[0]!.turnId;
  let sent: Attachment[] = [];
  let turnId = "";
  assert.equal(await retrySend(s, M, T, before, async (m, atts) => { sent = atts; turnId = m.turnId; }, () => {}), null);
  assert.deepEqual(sent.map((a) => a.name), ["shot.png"]);
  assert.notEqual(turnId, before);
  assert.equal(locals(s)[0]?.state, "sent");
});

test("an edit puts the text and the files back, and keeps the draft typed since after them", async () => {
  const s = withDraft("first [shot.png]", [shot]);
  await sendDraft(s, M, T, "first [shot.png]", refused("busy"), () => {});
  s.drafts.set(key, "second");
  const rev = s.draftRev;
  assert.equal(editSend(s, M, T, locals(s)[0]!.turnId), true);
  assert.equal(s.drafts.get(key), "first [shot.png]\n\nsecond");
  assert.deepEqual(pendingAttachments(s, M, T).map((a) => a.tag), ["[shot.png]"]);
  assert.equal(s.draftRev, rev + 1);
  assert.equal(locals(s).length, 0);
});

test("a draft typed while a send goes is not touched when the daemon answers", async () => {
  const s = withDraft("first");
  let answer!: () => void;
  const going = sendDraft(s, M, T, "first", () => new Promise<void>((r) => { answer = r; }), () => {});
  s.drafts.set(key, "second");
  answer();
  await going;
  assert.equal(s.drafts.get(key), "second");
});

test("with no connection the message waits, and goes when the machine connects", async () => {
  const s = withDraft("hi");
  await sendDraft(s, M, T, "hi", refused("not connected"), () => {});
  assert.equal(locals(s)[0]?.state, "waiting");
  let sent = 0;
  sendWaiting(s, M, async () => { sent++; }, () => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(sent, 1);
  assert.equal(locals(s)[0]?.state, "sent");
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
