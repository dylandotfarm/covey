import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachment } from "@covey/protocol";
import type { TaggedAttachment } from "./attachments.js";
import type { PastedText } from "@covey/client";

// A Store reads the config on construction. Point it at an empty directory so
// the test never sees the machine list of whoever runs it.
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-cfg-"));
const { Store } = await import("./store.js");

interface Sent { type: string; text: string; turnId?: string; attachments?: Attachment[] }

/** A store with one thread open and a client that records what it is asked to send. */
function harness(pending: TaggedAttachment[], held: PastedText[] = []) {
  const sent: Sent[] = [];
  const store = new Store([]);
  const s = store as any;
  s.state.view = { machine: "m", threadId: "t", thread: null, items: new Map(), loading: false, error: null, hasMore: false, loadingOlder: false, seq: 0 };
  s.clients.set("m", { command: async (c: Sent) => { sent.push(c); return {}; } });
  store.setAttachments("t", pending);
  store.setPastes("t", held);
  return { store, sent };
}

/** The store's connections, for a test that swaps one. */
const clientsOf = (store: object) => (store as unknown as { clients: Map<string, unknown> }).clients;

const tagged = (name: string, tag: string): TaggedAttachment => ({ name, path: `/a/${name}`, mimeType: "image/png", tag });

/** Let the promises of a send settle. */
const settle = () => new Promise((r) => setImmediate(r));

test("a file whose tag the user deleted does not go with the turn", async () => {
  const { store, sent } = harness([tagged("shot.png", "[shot.png]"), tagged("shot.png", "[shot.png 2]")]);
  store.sendMessage("compare [shot.png] with what I said");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.attachments?.map((a) => a.name), ["shot.png"], "only the file whose tag survived should be sent");
  assert.equal(store.attachments("t").length, 0, "the send clears the pending list");
});

test("deleting every tag sends a turn with no attachments at all", () => {
  const { store, sent } = harness([tagged("shot.png", "[shot.png]")]);
  store.sendMessage("never mind");
  assert.equal(sent[0]!.attachments, undefined);
});

test("the tag stays in the client and never reaches the wire", () => {
  const { store, sent } = harness([{ ...tagged("shot.png", "[shot.png]"), paths: "/a/shot.png" }]);
  store.sendMessage("look at [shot.png]");
  const a = sent[0]!.attachments![0]!;
  assert.ok(!("tag" in a), `the wire attachment must carry no tag, got ${JSON.stringify(a)}`);
  assert.ok(!("paths" in a), "nor the path text the chip reveals, which is the composer's alone");
  assert.equal(a.path, "/a/shot.png", "the real path still goes, so the daemon can copy the file");
});

const LOG = "Traceback:\n  line one\n  line two";

test("a held paste goes to the wire as its lines, where the chip stood", () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  store.sendMessage("what is this [pasted 3 lines] about");
  assert.equal(sent[0]!.text, `what is this ${LOG} about`, "the agent reads the lines, never the chip");
  assert.equal(store.pastes("t").length, 0, "the send clears the held text");
});

test("text whose chip the reader deleted does not go with the turn", () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  store.sendMessage("never mind");
  assert.equal(sent[0]!.text, "never mind");
  assert.equal(store.pastes("t").length, 0);
});

test("a chip is a whole turn on its own", () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  store.sendMessage("[pasted 3 lines]");
  assert.equal(sent[0]!.text, LOG);
});

// ---- the message in the transcript before the daemon has it ----------------

const locals = (store: InstanceType<typeof Store>) => store.state.outbox.of("m", "t");

test("a send empties the composer's files at once and puts the message in the transcript, marked", () => {
  const { store } = harness([tagged("shot.png", "[shot.png]")]);
  clientsOf(store).set("m", { command: () => new Promise(() => {}) });
  const m = store.sendMessage("look at [shot.png]")!;
  assert.equal(store.attachments("t").length, 0, "the files leave the composer with the text");
  assert.deepEqual(locals(store).map((x) => [x.text, x.state]), [["look at [shot.png]", "sending"]]);
  assert.equal(m.attachments.length, 1, "the message keeps its files for a retry");
});

test("the daemon's confirm and its item take the local message's place, with no copy", async () => {
  const { store } = harness([]);
  const m = store.sendMessage("hello")!;
  await settle();
  assert.equal(locals(store)[0]?.state, "sent", "the answer came; the item has not");
  (store as unknown as { applyThread(machine: string, threadId: string, ev: unknown): void }).applyThread("m", "t", { kind: "item.upserted", seq: 1, item: { id: `u:${m.turnId}`, threadId: "t", turnId: m.turnId, seq: 1, createdAt: "", updatedAt: "", kind: "user", text: "hello", attachments: [] } });
  assert.equal(locals(store).length, 0, "the daemon's item is the message now");
});

test("a send that fails stays in the transcript with its files and pastes, and says why once", async () => {
  const { store } = harness([tagged("shot.png", "[shot.png]")], [{ tag: "[pasted 3 lines]", text: LOG }]);
  clientsOf(store).set("m", { command: async () => { throw new Error("thread not found"); } });
  store.sendMessage("look at [shot.png] and [pasted 3 lines]");
  await settle();
  const m = locals(store)[0]!;
  assert.equal(m.state, "failed");
  assert.equal(m.attachments.length, 1);
  assert.equal(m.pastes?.length, 1);
  assert.equal(store.state.notice?.text, "Not sent: thread not found.");
});

test("a retry sends the failed message again under a new turn id", async () => {
  const { store, sent } = harness([]);
  let fail = true;
  clientsOf(store).set("m", { command: async (c: Sent) => { sent.push(c); if (fail) throw new Error("thread not found"); return {}; } });
  const first = store.sendMessage("hello")!;
  await settle();
  fail = false;
  assert.equal(store.failedSend()?.turnId, first.turnId);
  store.retrySend(first.turnId);
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.text, "hello");
  assert.notEqual(sent[1]!.turnId, sent[0]!.turnId);
  assert.equal(locals(store)[0]?.state, "sent");
  assert.equal(store.failedSend(), undefined);
});

test("an edit puts the failed message back in the composer, before the draft typed since", async () => {
  const { store } = harness([tagged("shot.png", "[shot.png]")]);
  clientsOf(store).set("m", { command: async () => { throw new Error("thread not found"); } });
  const m = store.sendMessage("look at [shot.png]")!;
  await settle();
  store.setDraft("t", "and another thing");
  assert.equal(store.editSend(m.turnId), "look at [shot.png]\n\nand another thing");
  assert.equal(store.draft("t"), "look at [shot.png]\n\nand another thing");
  assert.deepEqual(store.attachments("t").map((a) => a.tag), ["[shot.png]"]);
  assert.equal(locals(store).length, 0, "the message left the transcript");
});

test("a draft typed while a send goes is not touched by it", async () => {
  const { store } = harness([]);
  let answer!: () => void;
  clientsOf(store).set("m", { command: () => new Promise<void>((r) => { answer = r; }) });
  store.sendMessage("first");
  store.setDraft("t", "second");
  // A second message goes at once too; nothing waits for the first.
  store.sendMessage("second");
  store.setDraft("t", "third, still typing");
  answer();
  await settle();
  assert.equal(store.draft("t"), "third, still typing");
  assert.deepEqual(locals(store).map((x) => x.text), ["first", "second"]);
});

test("with no connection the message waits, and goes when the machine connects", async () => {
  const { store, sent } = harness([]);
  clientsOf(store).delete("m");
  const m = store.sendMessage("hello")!;
  await settle();
  assert.equal(locals(store)[0]?.state, "waiting");
  assert.equal(store.state.notice, null, "a wait is a mark, not an error");
  clientsOf(store).set("m", { command: async (c: Sent) => { sent.push(c); return {}; } });
  store.sendWaiting("m");
  await settle();
  assert.equal(sent.length, 1);
  assert.notEqual(locals(store)[0]?.turnId, m.turnId);
  assert.equal(locals(store)[0]?.state, "sent");
});
