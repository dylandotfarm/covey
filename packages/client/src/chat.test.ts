import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project } from "@covey/protocol";
import { chatOpenError, chatTarget, type ChatMachine } from "./chat.js";

const chat = { id: "c", kind: "local", localId: ".covey", title: "covey" } as Project;
const notes = { id: "n", kind: "local", localId: "notes", title: "Notes" } as Project;
const m = (key: string, o: Partial<ChatMachine> = {}): ChatMachine => ({ key, connected: true, fleet: "covey", projects: [notes], ...o });

test("the machine that holds the chat is asked, so every client lands in one conversation", () => {
  assert.deepEqual(chatTarget([m("box"), m("pi", { projects: [notes, chat] })], "covey"), { kind: "open", key: "pi" });
});

test("one machine is asked without a question, and several are the reader's to choose", () => {
  assert.deepEqual(chatTarget([m("box"), m("pi", { connected: false })], "covey"), { kind: "open", key: "box" });
  assert.deepEqual(chatTarget([m("box"), m("pi")], "covey"), { kind: "choose", keys: ["box", "pi"] });
});

test("a fleet is a real line: a chat across it is not this fleet's chat", () => {
  const work = m("laptop", { fleet: "work", projects: [chat] });
  assert.deepEqual(chatTarget([work, m("box")], "covey"), { kind: "open", key: "box" });
  assert.deepEqual(chatTarget([work, m("box")], "work"), { kind: "open", key: "laptop" });
  // A holder that is away is not asked, and no second chat starts beside it:
  // the conversation would split in two.
  assert.deepEqual(chatTarget([m("pi", { connected: false, projects: [chat] }), m("box")], "covey"), { kind: "away", key: "pi" });
  assert.deepEqual(chatTarget([m("pi", { connected: false })], "covey"), { kind: "none" });
});

test("a daemon from before the chat is named as one that needs an update", () => {
  assert.match(chatOpenError("unknown method chat.open", "pi"), /pi runs a covey from before the covey chat/);
  assert.match(chatOpenError("io", "pi"), /could not open the covey chat on pi: io/);
});
