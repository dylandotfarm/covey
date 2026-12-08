/**
 * The rules a composer keeps for a message on its way out (#335, #336), and
 * for the local message that stands in the transcript until the daemon has it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TimelineItem } from "@covey/protocol";
import { LOCAL_LINGER_MS, Outbox, failedLine, isLocalItem, localItemMark, localMark, mergeDraft, sendUnsure, unsentLine, withLocal } from "./outbox.js";

test("a send that failed says why, and that the message is still in the composer", () => {
  assert.equal(unsentLine("not connected"), "Not sent: not connected. Your message is still here.");
  assert.equal(unsentLine("thread not found."), "Not sent: thread not found. Your message is still here.");
});

test("a send whose answer did not come is not called unsent, because the daemon may have it", () => {
  assert.ok(sendUnsure("disconnected"));
  assert.ok(sendUnsure("command timed out"));
  assert.ok(!sendUnsure("not connected"));
  assert.equal(unsentLine("disconnected"), "Not confirmed: disconnected. Your message is still here.");
});

test("an empty reason still makes a sentence", () => {
  assert.equal(unsentLine(""), "Not sent: no answer. Your message is still here.");
});

// ---- the local message -------------------------------------------------------

const M = "ws://pi:3790";
const T = "t1";
const user = (turnId: string, seq: number): TimelineItem => ({ id: `u:${turnId}`, threadId: T, turnId, seq, createdAt: "", updatedAt: "", kind: "user", text: "hi", attachments: [] });
const settled = () => new Promise((r) => setImmediate(r));

function boxWith(text = "hello") {
  const box = new Outbox();
  const m = box.add({ machine: M, threadId: T, turnId: "a", draft: text, text, attachments: [] });
  return { box, m };
}

test("a message on its way paints after the transcript, as the item the daemon will send", () => {
  const { box } = boxWith();
  const items = withLocal([user("x", 4)], box.of(M, T));
  assert.equal(items.length, 2);
  const last = items[1]!;
  assert.ok(isLocalItem(last));
  assert.equal(last.id, "u:a", "the daemon's own id, so the swap is in place");
  assert.ok(last.seq > 4);
  assert.equal(localItemMark(last, "Tap"), "sending…");
});

test("the daemon's item takes the local message's place: never twice, in either order", async () => {
  const { box, m } = boxWith();
  // The item before the answer: the local one is hidden at once.
  assert.equal(withLocal([user("a", 1)], box.of(M, T)).length, 1);
  assert.equal(await box.deliver(m, async () => {}, () => {}), null);
  assert.equal(box.of(M, T)[0]?.state, "sent");
  // The answer before the item: still painted, and with no mark.
  assert.equal(localMark(box.of(M, T)[0]!, "Tap"), null);
  assert.equal(withLocal([], box.of(M, T)).length, 1);
  assert.equal(box.settle(M, T, (id) => id === "u:a"), true);
  assert.equal(box.of(M, T).length, 0);
});

test("a confirmed message whose item never comes goes after a while", async () => {
  const { box, m } = boxWith();
  await box.deliver(m, async () => {}, () => {});
  const later = Date.now() + LOCAL_LINGER_MS + 1;
  assert.equal(withLocal([], box.of(M, T), later).length, 0);
  assert.equal(box.settle(M, T, () => false, later), true);
});

test("a failed send stays, with a short mark that ends with what to do", async () => {
  const { box, m } = boxWith();
  const changes: number[] = [];
  assert.equal(await box.deliver(m, async () => { throw new Error("thread not found"); }, () => changes.push(box.rev)), "thread not found");
  const f = box.of(M, T)[0]!;
  assert.equal(f.state, "failed");
  assert.equal(localMark(f, "Tap"), "Not sent. Tap to retry");
  assert.equal(localMark(f, "Click"), "Not sent. Click to retry");
  assert.equal(failedLine("thread not found."), "Not sent: thread not found.");
  assert.equal(changes.length, 1);
});

test("an answer that did not come says not confirmed, because the daemon may have it", async () => {
  const { box, m } = boxWith();
  await box.deliver(m, async () => { throw new Error("disconnected"); }, () => {});
  assert.equal(localMark(box.of(M, T)[0]!, "Tap"), "Not confirmed. Tap to retry");
  assert.equal(failedLine("turn.send timed out"), "Not confirmed: turn.send timed out.");
});

test("no connection is a wait, not a failure, and the machine's waits can be found", async () => {
  const { box, m } = boxWith();
  await box.deliver(m, async () => { throw new Error("not connected"); }, () => {});
  assert.equal(box.of(M, T)[0]?.state, "waiting");
  assert.equal(localMark(box.of(M, T)[0]!, "Tap"), "Sends when connected");
  assert.deepEqual(box.waiting(M).map((x) => x.turnId), ["a"]);
  assert.deepEqual(box.waiting("ws://other:3790"), []);
});

test("a retry goes under a new turn id, and only for a message that did not go", async () => {
  const { box, m } = boxWith();
  assert.equal(box.again(M, T, "a", "b"), undefined, "a message on its way is not sent twice");
  await box.deliver(m, async () => { throw new Error("thread not found"); }, () => {});
  const again = box.again(M, T, "a", "b")!;
  assert.equal(again.turnId, "b");
  assert.equal(again.state, "sending");
  assert.equal(again.reason, undefined);
  assert.equal(box.of(M, T).length, 1);
});

test("a cleared conversation takes the confirmed messages, and keeps the ones that did not go", async () => {
  const box = new Outbox();
  const a = box.add({ machine: M, threadId: T, turnId: "a", draft: "a", text: "a", attachments: [] });
  const b = box.add({ machine: M, threadId: T, turnId: "b", draft: "b", text: "b", attachments: [] });
  await box.deliver(a, async () => {}, () => {});
  await box.deliver(b, async () => { throw new Error("busy"); }, () => {});
  box.cleared(M, T);
  assert.deepEqual(box.of(M, T).map((x) => x.turnId), ["b"]);
  await settled();
});

test("an edit puts the failed text first, then a blank line, then the draft typed since", () => {
  assert.equal(mergeDraft("first", ""), "first");
  assert.equal(mergeDraft("first", "  "), "first");
  assert.equal(mergeDraft("first", "second"), "first\n\nsecond");
  assert.equal(mergeDraft("first", "first and more"), "first and more");
});

test("a thread with no local messages gives one list, so a memo sees no change", () => {
  const box = new Outbox();
  assert.equal(box.of(M, T), box.of(M, "other"));
  const items = [user("x", 1)];
  assert.equal(withLocal(items, box.of(M, T)), items);
});
