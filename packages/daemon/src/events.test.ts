/**
 * The event bus of #251 step 3 with a real database and no engine: what is
 * written down before an action runs, what is recorded after it, how a chain
 * of events stops, and how long a row is kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "./db.js";
import { EventBus, JOURNAL_CAP, JOURNAL_KEEP_MS, MAX_CHAIN_DEPTH, draft, type ActionHandler, type BusOptions } from "./events.js";
import { DEFAULT_RULES, type Rule } from "./rules.js";
import { eventOf, pullLink } from "./eventsOf.js";

function setup(over: { handlers?: BusOptions<undefined>["handlers"]; rules?: Rule[]; background?: BusOptions<undefined>["background"]; warn?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-events-"));
  const db = new Db(dir);
  let clock = Date.parse("2026-12-05T10:00:00Z");
  const warnings: string[] = [];
  const logs: string[] = [];
  const bus = new EventBus<undefined>({
    db, now: () => clock, rules: () => over.rules ?? DEFAULT_RULES, handlers: over.handlers ?? {},
    machine: () => ({ id: "m1", fleet: "work" }), project: () => "github.com/o/r",
    warn: (_t, text) => { over.warn?.(); warnings.push(text); }, redact: (_id, v) => v, background: over.background, log: (m) => logs.push(m),
  });
  return { db, bus, warnings, logs, advance: (ms: number) => { clock += ms; }, cleanup: () => { db.sql.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const timer = (thread = "t1") => draft("timer.fired", thread, { round: 1, note: "n" });

test("every event has the one shape, with the machine, the fleet and the project filled in", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const [e] = await s.bus.emit([draft("issue.taken", "t1", { number: 7, title: "x" }, [{ kind: "issue", label: "#7", url: "https://example/7" }])]);
  assert.deepEqual(Object.keys(e!).sort(), ["at", "batch", "cause", "data", "fleet", "id", "kind", "links", "machine", "project", "source", "thread"]);
  assert.equal(e!.source, "covey");
  assert.equal(e!.machine, "m1");
  assert.equal(e!.fleet, "work");
  assert.equal(e!.project, "github.com/o/r");
  assert.equal(e!.cause, null);
  assert.deepEqual(s.db.getEvent(e!.id)!.event, e, "the journal holds what was emitted");
});

test("the event is written before its action runs, and the action is recorded as it starts and as it ends", async (t) => {
  let seen: unknown = null;
  const s = setup({ handlers: { turn: ({ events }) => { seen = s.db.getEvent(events[0]!.id); } } });
  t.after(s.cleanup);
  const [e] = await s.bus.emit([timer()]);
  const during = seen as { event: { id: string }; actions: { state: string }[] };
  assert.equal(during.event.id, e!.id, "the row existed while the action ran");
  assert.deepEqual(during.actions.map((a) => a.state), ["started"], "and said the action had started");
  const after = s.db.getEvent(e!.id)!.actions;
  assert.deepEqual(after.map((a) => [a.rule, a.action, a.state]), [["timer.turn", "turn", "done"]], "the result replaced it");
});

test("the batch's events share one batch id, and one batch is one run of an action", async (t) => {
  let runs = 0;
  const s = setup({ handlers: { turn: () => { runs++; } } });
  t.after(s.cleanup);
  const links = [pullLink({ number: 1, url: "u" })];
  const batch = await s.bus.emit([
    eventOf("t1", "author", { kind: "conflict", head: "h" }, links),
    eventOf("t1", "author", { kind: "closed" }, links),
  ]);
  assert.equal(new Set(batch.map((e) => e.batch)).size, 1);
  assert.equal(runs, 1);
});

test("an action that is synchronous is finished when emit returns", () => {
  const s = setup({ handlers: { note: () => { wrote = true; } } });
  let wrote = false;
  void s.bus.emit([draft("limit.hit", "t1", { round: 1, dueAt: "d", resetsAt: null })]);
  assert.equal(wrote, true, "armUsageLimit relies on this: its note is written inside the call");
  s.cleanup();
});

test("a failed action undoes nothing: the next runs, the row says why, and a note names the action", async (t) => {
  const order: string[] = [];
  const s = setup({ handlers: {
    note: () => { order.push("note"); throw new Error("disk full"); },
    archive: () => { order.push("archive"); },
  } });
  t.after(s.cleanup);
  const [e] = await s.bus.emit([draft("review.signedOff", "t1", { author: "a", number: 1, signedOff: 1, required: 1, note: null })]);
  assert.deepEqual(order, ["note", "archive"]);
  assert.deepEqual(s.db.getEvent(e!.id)!.actions.map((a) => [a.action, a.state, a.detail]), [["note", "failed", "disk full"], ["archive", "done", null]]);
  assert.match(s.warnings[0]!, /could not run note for the rule signedoff\.note after review\.signedOff: disk full\. What covey decided stands/);
});

test("an action that is refused or has nothing to do says so, and is not a failure", async (t) => {
  const s = setup({ handlers: { turn: () => ({ state: "skipped", detail: "no turn to send" }) } });
  t.after(s.cleanup);
  const [e] = await s.bus.emit([timer()]);
  assert.deepEqual(s.db.getEvent(e!.id)!.actions.map((a) => [a.state, a.detail]), [["skipped", "no turn to send"]]);
  assert.deepEqual(s.warnings, []);
});

/** A table whose one rule turns every timer into another timer: the loop `cause` exists to stop. */
const LOOP: Rule[] = [{ id: "loop", on: "timer.fired", do: ["turn"] }];

test("a chain of events stops at a depth of three, with a note that names the rule", async (t) => {
  // A real loop is one act that makes the next event in a separate emit, as an
  // archive makes `thread.archived`; the cause comes from the action running.
  const s = setup({ rules: LOOP, handlers: { turn: ({ events }) => { void s.bus.emit([timer(events[0]!.thread)]); } } });
  t.after(s.cleanup);
  await s.bus.emit([timer()]);
  const rows = s.db.listEvents({}).reverse();
  assert.equal(rows.length, MAX_CHAIN_DEPTH + 1, "the first event and three that follow it, and no more");
  assert.deepEqual(rows.map((r) => r.event.cause), [null, rows[0]!.event.id, rows[1]!.event.id, rows[2]!.event.id], "each is caused by the one before");
  assert.deepEqual(rows.map((r) => r.actions.map((a) => a.state)), [["done"], ["done"], ["done"], []], "the fourth was journaled and ran nothing");
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0]!, /stopped a chain of events at a depth of 3/);
  assert.match(s.warnings[0]!, /the rule loop did not run turn/);
});

test("an event made while an action runs is caused by it, and one made after it ended is not", async (t) => {
  let late: (() => void) | null = null;
  const s = setup({ rules: [{ id: "r", on: "pr.closed", do: ["archive"] }], handlers: {
    archive: ({ events }) => {
      void s.bus.emit([draft("thread.archived", events[0]!.thread, { title: "x" })]);
      late = () => { void s.bus.emit([draft("thread.archived", "t9", { title: "late" })]); };
    },
  } });
  t.after(s.cleanup);
  const [closed] = await s.bus.emit([draft("pr.closed", "t1", { role: "author" })]);
  late!();
  const archived = s.db.listEvents({ kind: "thread.archived" }).reverse();
  assert.equal(archived[0]!.event.cause, closed!.id);
  assert.equal(archived[1]!.event.cause, null, "a callback after the action is nobody's effect");
});

test("an event an action made carries its cause, and joins the batch of the event that caused it", async (t) => {
  const s = setup({ rules: [{ id: "r", on: "pr.ready", do: ["merge"] }], handlers: {
    merge: ({ events }) => ({ state: "done", emit: [draft("pr.merged", events[0]!.thread, { role: "author", by: "covey", method: "merge" })] }),
  } });
  t.after(s.cleanup);
  const batch = await s.bus.emit([draft("pr.ready", "t1", { role: "author", policy: "auto", head: "h", method: "merge" })]);
  assert.equal(batch.length, 2);
  assert.equal(batch[1]!.cause, batch[0]!.id);
  assert.equal(batch[1]!.batch, batch[0]!.batch);
});

test("settle runs between the decisions and the acts, and its events are in the batch the acts see", async (t) => {
  const order: string[] = [];
  const handlers: Record<string, ActionHandler<undefined>> = {
    merge: () => { order.push("merge"); },
    turn: ({ batch }) => { order.push(`turn:${batch.map((e) => e.kind).join("+")}`); },
  };
  const s = setup({ handlers, rules: [
    { id: "a", on: "pr.checks", do: ["turn"] },
    { id: "b", on: "pr.ready", do: ["merge"] },
  ] });
  t.after(s.cleanup);
  await s.bus.emit([
    draft("pr.checks", "t1", { role: "author", ci: "passing", head: "h", failed: [], block: null }),
    draft("pr.ready", "t1", { role: "author", policy: "auto", head: "h", method: "merge" }),
  ], { settle: () => { order.push("settle"); return [draft("issue.taken", "t1", { number: 1, title: null })]; } });
  assert.deepEqual(order, ["merge", "settle", "turn:pr.checks+pr.ready+issue.taken"]);
});

test("an action a restart cut short is marked, and never run again", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const [e] = await s.bus.emit([timer()]);
  s.db.setEventActions(e!.id, [{ rule: "timer.turn", action: "turn", state: "started", detail: null, at: "2026-12-05T10:00:00.000Z" }]);
  s.bus.start();
  const [a] = s.db.getEvent(e!.id)!.actions;
  assert.equal(a!.state, "interrupted");
  assert.match(a!.detail!, /daemon stopped/);
});

test("a row is kept for 72 hours, and the journal holds at most its cap", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const [old] = await s.bus.emit([timer()]);
  s.advance(JOURNAL_KEEP_MS - 1000);
  const [fresh] = await s.bus.emit([timer()]);
  assert.ok(s.db.getEvent(old!.id), "just inside 72 hours");
  s.advance(2000 + 60_000);
  await s.bus.emit([timer()]);
  assert.equal(s.db.getEvent(old!.id), null, "past 72 hours");
  assert.ok(s.db.getEvent(fresh!.id));
  s.db.pruneEvents("2000-01-01T00:00:00Z", 2);
  assert.equal(s.db.listEvents({ limit: 100 }).length, 2, "the cap keeps the newest");
  assert.ok(JOURNAL_CAP >= 1000);
});

test("the journal reads by thread (a prefix will do), kind, batch and time, newest first", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.bus.emit([draft("issue.taken", "abc12345", { number: 1, title: null })]);
  s.advance(60_000);
  const batch = await s.bus.emit([timer("zzz99999"), draft("issue.taken", "zzz99999", { number: 2, title: null })]);
  assert.deepEqual(s.db.listEvents({}).map((r) => r.event.data), [{ number: 2, title: null }, { round: 1, note: "n" }, { number: 1, title: null }]);
  assert.equal(s.db.listEvents({ thread: "abc" }).length, 1);
  assert.equal(s.db.listEvents({ kind: "timer.fired" }).length, 1);
  assert.equal(s.db.listEvents({ batch: batch[0]!.batch }).length, 2);
  assert.equal(s.db.listEvents({ since: "2026-12-05T10:00:30.000Z" }).length, 2);
  assert.equal(s.db.listEvents({ limit: 1 }).length, 1);
});

test("a background action does not hold emit; it starts after the batch and its result replaces its own row (#300)", async (t) => {
  let free = () => {};
  const order: string[] = [];
  const s = setup({
    rules: [{ id: "slow", on: "timer.fired", do: [{ run: ["./a"] }, "note", { run: ["./b"] }] }] as unknown as Rule[],
    background: ["run"],
    handlers: {
      run: async ({ planned }) => {
        order.push(`start ${planned.label}`);
        if (planned.label.endsWith("a")) await new Promise<void>((r) => { free = r; });
        order.push(`end ${planned.label}`);
        return { state: "done", detail: planned.label };
      },
      note: () => { order.push("note"); },
    },
  });
  t.after(s.cleanup);
  const [e] = await s.bus.emit([timer()]);
  assert.deepEqual(order, ["note"], "emit ended before any background action started");
  const rows = () => s.db.getEvent(e!.id)!.actions.map((a) => `${a.action}:${a.state}`);
  assert.deepEqual(rows(), ["run ./a:started", "note:done", "run ./b:started"]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["note", "start run ./a"], "the second waits for the first");
  free();
  await s.bus.idle();
  assert.deepEqual(order, ["note", "start run ./a", "end run ./a", "start run ./b", "end run ./b"]);
  assert.deepEqual(rows(), ["run ./a:done", "note:done", "run ./b:done"], "each result replaced its own row, not the last one");
});

test("a background action whose failure cannot be recorded goes to the log and never rejects", async (t) => {
  const s = setup({
    rules: [{ id: "slow", on: "timer.fired", do: [{ run: ["./a"] }] }] as unknown as Rule[],
    background: ["run"],
    handlers: { run: async () => { throw new Error("boom"); } },
    // As at shutdown: the note about the failure cannot be written either.
    warn: () => { throw new Error("the database is closed"); },
  });
  t.after(s.cleanup);
  await s.bus.emit([timer()]);
  await s.bus.idle();
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0]!, /could not record its result: the database is closed/);
});
