import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuestionItem, TimelineItem } from "@covey/protocol";
import { parseAnswerArgs, pick, routedAsks } from "./answer.js";

const ok = (argv: string[]) => { const r = parseAnswerArgs(argv); assert.ok("request" in r, JSON.stringify(r)); return r.request; };
const bad = (argv: string[]) => { const r = parseAnswerArgs(argv); assert.ok("error" in r, `${argv.join(" ")} parsed`); return r.error; };

test("each spelling asks for what it says", () => {
  assert.deepEqual(ok(["answer"]), { kind: "list" });
  assert.deepEqual(ok(["answer", "t1", "r1", "--choice", "branch"]), { kind: "question", thread: "t1", request: "r1", answers: ["branch"] });
  assert.deepEqual(ok(["answer", "t1", "r1", "--choice", "a", "--text", "free words"]), { kind: "question", thread: "t1", request: "r1", answers: ["a", "free words"] });
  assert.deepEqual(ok(["answer", "t1", "r1", "--allow"]), { kind: "approval", thread: "t1", request: "r1", behavior: "allow", message: null });
  assert.deepEqual(ok(["answer", "t1", "r1", "--deny", "--message", "no force push"]), { kind: "approval", thread: "t1", request: "r1", behavior: "deny", message: "no force push" });
});

test("a wrong spelling is a sentence", () => {
  assert.match(bad(["answer", "t1"]), /thread and the request/);
  assert.match(bad(["answer", "t1", "r1"]), /--choice or --text/);
  assert.match(bad(["answer", "t1", "r1", "--allow", "--deny"]), /exclude/);
  assert.match(bad(["answer", "t1", "r1", "--allow", "--text", "x"]), /approval/);
  assert.match(bad(["answer", "t1", "r1", "--choice"]), /needs a value/);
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
