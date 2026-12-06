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

interface Sent { type: string; text: string; attachments?: Attachment[] }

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

test("a file whose tag the user deleted does not go with the turn", async () => {
  const { store, sent } = harness([tagged("shot.png", "[shot.png]"), tagged("shot.png", "[shot.png 2]")]);
  await store.sendTurn("compare [shot.png] with what I said");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.attachments?.map((a) => a.name), ["shot.png"], "only the file whose tag survived should be sent");
  assert.equal(store.attachments("t").length, 0, "the send clears the pending list");
});

test("deleting every tag sends a turn with no attachments at all", async () => {
  const { store, sent } = harness([tagged("shot.png", "[shot.png]")]);
  await store.sendTurn("never mind");
  assert.equal(sent[0]!.attachments, undefined);
});

test("the tag stays in the client and never reaches the wire", async () => {
  const { store, sent } = harness([{ ...tagged("shot.png", "[shot.png]"), paths: "/a/shot.png" }]);
  await store.sendTurn("look at [shot.png]");
  const a = sent[0]!.attachments![0]!;
  assert.ok(!("tag" in a), `the wire attachment must carry no tag, got ${JSON.stringify(a)}`);
  assert.ok(!("paths" in a), "nor the path text the chip reveals, which is the composer's alone");
  assert.equal(a.path, "/a/shot.png", "the real path still goes, so the daemon can copy the file");
});

const LOG = "Traceback:\n  line one\n  line two";

test("a held paste goes to the wire as its lines, where the chip stood", async () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  await store.sendTurn("what is this [pasted 3 lines] about");
  assert.equal(sent[0]!.text, `what is this ${LOG} about`, "the agent reads the lines, never the chip");
  assert.equal(store.pastes("t").length, 0, "the send clears the held text");
});

test("text whose chip the reader deleted does not go with the turn", async () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  await store.sendTurn("never mind");
  assert.equal(sent[0]!.text, "never mind");
  assert.equal(store.pastes("t").length, 0);
});

test("a chip is a whole turn on its own", async () => {
  const { store, sent } = harness([], [{ tag: "[pasted 3 lines]", text: LOG }]);
  await store.sendTurn("[pasted 3 lines]");
  assert.equal(sent[0]!.text, LOG);
});

test("a send that fails keeps the files and the held text, and says so in one line (#335)", async () => {
  const { store } = harness([tagged("shot.png", "[shot.png]")], [{ tag: "[pasted 3 lines]", text: LOG }]);
  clientsOf(store).set("m", { command: async () => { throw new Error("not connected"); } });
  const ok = await store.sendTurn("look at [shot.png] and [pasted 3 lines]");
  assert.equal(ok, false, "the caller keeps the draft");
  assert.equal(store.attachments("t").length, 1);
  assert.equal(store.pastes("t").length, 1);
  assert.equal(store.state.notice?.text, "Not sent: not connected. Your message is still here.");
});

test("a send to a machine with no connection keeps the draft and says so", async () => {
  const { store } = harness([]);
  clientsOf(store).delete("m");
  assert.equal(await store.sendTurn("hello"), false);
  assert.equal(store.state.notice?.text, "Not sent: not connected. Your message is still here.");
});

test("a confirmed send answers true, so the caller empties the draft", async () => {
  const { store } = harness([]);
  assert.equal(await store.sendTurn("hello"), true);
});

test("a second enter while the first send waits sends nothing", async () => {
  const { store, sent } = harness([]);
  let answer!: () => void;
  clientsOf(store).set("m", { command: (c: Sent) => { sent.push(c); return new Promise<void>((r) => { answer = r; }); } });
  const first = store.sendTurn("hello");
  assert.equal(await store.sendTurn("hello"), false);
  answer();
  assert.equal(await first, true);
  assert.equal(sent.length, 1);
});
