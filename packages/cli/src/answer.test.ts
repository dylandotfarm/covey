import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuestionItem, Thread, TimelineItem } from "@covey/protocol";
import { parseAnswerArgs, pick, routedAsks, runAnswer } from "./answer.js";
import type { Rpc } from "./loop.js";

const ok = (argv: string[]) => { const r = parseAnswerArgs(argv); assert.ok("request" in r, JSON.stringify(r)); return r.request; };
const bad = (argv: string[]) => { const r = parseAnswerArgs(argv); assert.ok("error" in r, `${argv.join(" ")} parsed`); return r.error; };

test("each spelling asks for what it says", () => {
  assert.deepEqual(ok(["answer"]), { kind: "list" });
  assert.deepEqual(ok(["answer", "t1", "r1", "--choice", "branch"]), { kind: "question", thread: "t1", request: "r1", answers: ["branch"] });
  assert.deepEqual(ok(["answer", "t1", "r1", "--choice", "a", "--text", "free words"]), { kind: "question", thread: "t1", request: "r1", answers: ["a", "free words"] });
  assert.deepEqual(ok(["answer", "t1", "r1", "--allow"]), { kind: "approval", thread: "t1", request: "r1", behavior: "allow", message: null });
  assert.deepEqual(ok(["answer", "t1", "r1", "--deny", "--message", "no force push"]), { kind: "approval", thread: "t1", request: "r1", behavior: "deny", message: "no force push" });
  assert.deepEqual(ok(["answer", "--on", "box"]), { kind: "list", on: "box" });
  assert.deepEqual(ok(["answer", "--on", "box", "t1", "r1", "--allow"]), { kind: "approval", thread: "t1", request: "r1", behavior: "allow", message: null, on: "box" });
});

test("a wrong spelling is a sentence", () => {
  assert.match(bad(["answer", "t1"]), /thread and the request/);
  assert.match(bad(["answer", "t1", "r1"]), /--choice or --text/);
  assert.match(bad(["answer", "t1", "r1", "--allow", "--deny"]), /exclude/);
  assert.match(bad(["answer", "t1", "r1", "--allow", "--text", "x"]), /approval/);
  assert.match(bad(["answer", "t1", "r1", "--choice"]), /needs a value/);
  assert.match(bad(["answer", "--on"]), /needs a value/);
});

test("only a request that waits on the supervisor is listed, and a prefix names one", () => {
  const q = (id: string, state: "supervisor" | "escalated"): QuestionItem => ({
    id: `req:${id}`, threadId: "t", turnId: null, seq: 0, createdAt: "", updatedAt: "", kind: "question", requestId: id,
    questions: [{ question: "q", options: null }], answers: [], status: "pending", route: { to: "s", state, at: "" },
  });
  const items: TimelineItem[] = [q("aaaa1111", "supervisor"), q("bbbb2222", "escalated")];
  const asks = routedAsks(items);
  assert.deepEqual(asks.map((a) => a.requestId), ["aaaa1111"]);
  assert.ok("value" in pick(asks, (a) => a.requestId, "aaaa", "request"));
  assert.match((pick(asks, (a) => a.requestId, "zz", "request") as { error: string }).error, /no request named zz/);
});

test("--on answers on the machine that holds the thread, as the thread that spawned it (#306)", async () => {
  const calls: [string, string, unknown][] = [];
  const member = { id: "mem11111", title: "t", routedAsks: 1, origin: { by: "user", remoteParent: { machineId: "m-desk", threadId: "sup" } } } as unknown as Thread;
  const item = { id: "req:r1", kind: "question", requestId: "r1aaaaaa", threadId: member.id, questions: [{ question: "q", options: null }], answers: [], status: "pending", route: { to: "sup", state: "supervisor", at: "", machineId: "m-desk" } };
  const rpc = (who: string, answer: (m: string) => unknown): Rpc => ({ call: async (m: string, p: unknown) => { calls.push([who, m, p]); return answer(m); }, close: () => {} }) as unknown as Rpc;
  const connect = async (url: string): Promise<Rpc> => url.startsWith("ws://127.0.0.1")
    ? rpc("here", (m) => m === "hello" ? { name: "desk", machineId: "m-desk", settings: { fleet: null } } : m === "machine.access" ? { peers: [{ name: "box", url: "ws://box:3790", token: "tok", machineId: "m-box" }] } : {})
    : rpc("box", (m) => m === "hello" ? { name: "box", machineId: "m-box", settings: { fleet: null } } : m === "shell.snapshot" ? { threads: [member] } : m === "thread.snapshot" ? { items: [item] } : {});
  const out = await runAnswer({ kind: "question", thread: "mem", request: "r1", answers: ["yes"], on: "box" }, { threadId: "sup", port: 3790 } as never, connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  const hellos = calls.filter(([who, m]) => who === "box" && m === "hello").map(([, , p]) => (p as { threadId?: string }).threadId);
  assert.equal(hellos.at(-1), "sup", "the daemon there hears which thread answers");
  const sent = calls.find(([who, m]) => who === "box" && m === "command")?.[2] as { type: string; threadId: string };
  assert.equal(sent.type, "question.respond");
  assert.equal(sent.threadId, "mem11111");
  assert.ok(!calls.some(([who, m]) => who === "here" && m === "command"), "nothing was answered on this machine");
});
