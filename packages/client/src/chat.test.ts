import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project } from "@covey/protocol";
import { chatAwayError, chatOpenCall, chatOpenError, chatTarget, type ChatMachine, type ChatScope } from "./chat.js";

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

test("the covey chat reaches every fleet: one in another fleet is the one, and the reader's own fleet comes first", () => {
  const work = m("laptop", { fleet: "work", projects: [chat] });
  assert.deepEqual(chatTarget([work, m("box")], "covey"), { kind: "open", key: "laptop" });
  assert.deepEqual(chatTarget([work, m("box", { projects: [chat] })], "covey"), { kind: "open", key: "box" });
  // A new one starts in the reader's own fleet, and never across the line.
  assert.deepEqual(chatTarget([m("laptop", { fleet: "work" }), m("box")], "covey"), { kind: "open", key: "box" });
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

test("a fleet chat stays in its fleet, and is not the covey chat", () => {
  const own = { id: "f", kind: "local", localId: ".covey-fleet", title: "fleet" } as Project;
  const scope: ChatScope = { level: "fleet", fleet: "work" };
  assert.deepEqual(chatTarget([m("box", { projects: [own] }), m("laptop", { fleet: "work", projects: [chat] }), m("tower", { fleet: "Work" })], scope), { kind: "choose", keys: ["laptop", "tower"] });
  assert.deepEqual(chatTarget([m("laptop", { fleet: "work" }), m("tower", { fleet: "work", projects: [own] })], scope), { kind: "open", key: "tower" });
  assert.deepEqual(chatOpenCall(scope, "tower"), { method: "chat.openScoped", params: {} });
  assert.match(chatOpenError("unknown method chat.openScoped", "pi", scope), /pi runs a covey from before the fleet chat: update it/);
});

test("a project chat is asked of the machines of its pool alone, by the project each one holds", () => {
  const about = (id: string) => ({ id: `chat-${id}`, kind: "local", localId: `.covey-project-${id}`, chatOf: id, title: "Notes" }) as Project;
  const scope: ChatScope = { level: "project", fleet: "covey", title: "Notes", members: [{ key: "box", projectId: "n-box" }, { key: "pi", projectId: "n-pi" }] };
  assert.deepEqual(chatTarget([m("box"), m("pi"), m("mac")], scope), { kind: "choose", keys: ["box", "pi"] });
  // The chat of another project on box is not this one.
  assert.deepEqual(chatTarget([m("box", { projects: [about("other")] }), m("pi", { projects: [about("n-pi")] })], scope), { kind: "open", key: "pi" });
  assert.deepEqual(chatTarget([m("box"), m("pi", { connected: false, projects: [about("n-pi")] })], scope), { kind: "away", key: "pi" });
  assert.deepEqual(chatOpenCall(scope, "pi"), { method: "chat.openScoped", params: { projectId: "n-pi" } });
  assert.equal(chatAwayError("pi", scope), "The chat of Notes is on pi, which is not connected. It opens again when pi is back");
});
