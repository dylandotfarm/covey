/**
 * `covey answer`: the supervisor answers a thread it spawned (#54).
 *
 * A thread that asks a question or asks permission waits. When another thread
 * spawned it, the daemon sends the request to that thread as a turn that
 * starts `covey ask:`. This is the supported way to answer it: it sends the
 * same `question.respond` or `approval.respond` command the clients send, from
 * a connection that names the answering thread, and the daemon refuses any
 * thread but the one that spawned the asker.
 *
 * `--on <machine>` answers a thread on another machine of the fleet (#306).
 * The daemon there sent the request here with `ask.relay`, and the answer goes
 * back the way `covey admin --on` goes: this command asks its own daemon for
 * the fleet (`machine.access`), dials that machine with the fleet's token, and
 * names this thread at `hello`. The daemon there accepts the answer from the
 * thread its member names as `remoteParent`, and from no other.
 */
import { PROTOCOL_VERSION, type MachineInfo, type ApprovalItem, type QuestionItem, type Thread, type TimelineItem } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type LoopEnv, type LoopOutcome, type Rpc } from "./loop.js";
import { reachMachine } from "./admin.js";
import { PEER_BUDGET_MS } from "./threads.js";

export type AnswerRequest = (
  | { kind: "list" }
  | { kind: "question"; thread: string; request: string; answers: string[] }
  | { kind: "approval"; thread: string; request: string; behavior: "allow" | "deny"; message: string | null }
) & {
  /** The machine of the fleet that holds the thread that asked, when it is not this one (#306). */
  on?: string;
};

export const ANSWER_USAGE = `  covey answer [--on <machine>]
                             the requests of the threads you spawned that wait on you
  covey answer <thread> <request> --choice "<label>" | --text "<words>" ...
                             answer a question: one --choice or --text for each
                             question, in order
  covey answer <thread> <request> --allow | --deny [--message "<why>"]
                             decide an approval. <thread> and <request> are the
                             short ids in the covey ask: turn. If the reader must
                             decide, ask them in your own thread first, then answer
  --on <machine>             the thread that asked is on that machine of the fleet.
                             The covey ask: turn names it`;

export function parseAnswerArgs(argv: string[]): { request: AnswerRequest } | { error: string } {
  const got = parseWords(argv);
  if ("error" in got) return got;
  return { request: got.on ? { ...got.request, on: got.on } : got.request };
}

function parseWords(argv: string[]): { request: AnswerRequest; on?: string } | { error: string } {
  const rest = argv.slice(1);
  const valued = new Set(["--choice", "--text", "--message", "--thread", "--port", "--on"]);
  const words: string[] = [];
  const answers: string[] = [];
  let allow = false, deny = false, message: string | null = null, on: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (valued.has(a)) {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value` };
      if (a === "--choice" || a === "--text") answers.push(v);
      else if (a === "--message") message = v;
      else if (a === "--on") on = v;
    } else if (a === "--allow") allow = true;
    else if (a === "--deny") deny = true;
    else if (a.startsWith("--")) return { error: `unknown flag ${a}` };
    else words.push(a);
  }
  if (words.length === 0 && !allow && !deny && answers.length === 0) return { request: { kind: "list" }, on };
  if (words.length !== 2) return { error: "name the thread and the request, as the covey ask: turn does" };
  const [thread, request] = words as [string, string];
  if (allow && deny) return { error: "--allow and --deny exclude each other" };
  if (allow || deny) {
    if (answers.length) return { error: "--allow and --deny answer an approval; --choice and --text answer a question" };
    return { request: { kind: "approval", thread, request, behavior: allow ? "allow" : "deny", message }, on };
  }
  if (message !== null) return { error: "--message goes with --deny" };
  if (answers.length === 0) return { error: "give --choice or --text for a question, or --allow or --deny for an approval" };
  return { request: { kind: "question", thread, request, answers }, on };
}

type Ask = (QuestionItem | ApprovalItem) & { status: string };

/** The thread that spawned `t`, on this machine or on another (#306). */
export function parentOf(t: Thread): string | undefined {
  return t.origin?.parentThreadId ?? t.origin?.remoteParent?.threadId;
}

/** The pending requests of one thread that the daemon sent to its supervisor. */
export function routedAsks(items: TimelineItem[]): Ask[] {
  return items.filter((i): i is Ask => (i.kind === "question" || i.kind === "approval") && i.status === "pending" && i.route?.state === "supervisor");
}

/** One line for each question of a request, for the listing. */
export function describeAsk(thread: Thread, item: Ask): string {
  const head = `${thread.id.slice(0, 8)} ${item.requestId.slice(0, 8)} "${thread.title}"`;
  return item.kind === "question"
    ? `${head}: ${item.questions.map((q) => q.question).join(" / ")}`
    : `${head}: ${item.toolName}: ${item.summary}`;
}

/** The one thread or request a prefix names, or the sentence that says why not. */
export function pick<T>(list: T[], idOf: (t: T) => string, prefix: string, what: string): { value: T } | { error: string } {
  const hits = list.filter((t) => idOf(t).startsWith(prefix));
  if (hits.length === 1) return { value: hits[0]! };
  if (hits.length === 0) return { error: `no ${what} named ${prefix} waits on you` };
  return { error: `${prefix} names ${hits.length} ${what}s: ${hits.map((h) => idOf(h).slice(0, 12)).join(", ")}` };
}

export async function runAnswer(request: AnswerRequest, env: LoopEnv, connect: (url: string) => Promise<Rpc> = openRpc, budgetMs = PEER_BUDGET_MS): Promise<LoopOutcome> {
  if (!env.threadId) return { ok: false, lines: ["this command speaks for a covey thread: run it inside one (COVEY_THREAD_ID is set there), or pass --thread <id>"] };
  const me = env.threadId;
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const opened: Rpc[] = [];
  try {
    const info = (await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, threadId: me })) as MachineInfo;
    let on = rpc;
    if (request.on) {
      // Any fleet: the covey chat supervises across them, and the daemon there takes an answer from the parent alone.
      const there = await reachMachine(rpc, info, request.on, connect, budgetMs, opened, true);
      if (there && "error" in there) return { ok: false, lines: [there.error] };
      if (there) {
        on = there.rpc;
        // Said again, with this thread: the daemon there accepts an answer
        // only from the thread its member names as the supervisor.
        await on.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, threadId: me });
      }
    }
    return await answerOn(on, request, me);
  } catch (e) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
    for (const o of opened) o.close();
  }
}

/** List or answer on one daemon, the one that holds the threads that asked. */
async function answerOn(rpc: Rpc, request: AnswerRequest, me: string): Promise<LoopOutcome> {
  const snap = (await rpc.call("shell.snapshot", {})) as { threads: Thread[] };
  const mine = snap.threads.filter((t) => parentOf(t) === me && (t.routedAsks ?? 0) > 0);
  const found: { thread: Thread; item: Ask }[] = [];
  for (const thread of mine) {
    const got = (await rpc.call("thread.snapshot", { threadId: thread.id, limit: 50 })) as { items: TimelineItem[] };
    for (const item of routedAsks(got.items)) found.push({ thread, item });
  }
  if (request.kind === "list") {
    return { ok: true, lines: found.length ? found.map((f) => describeAsk(f.thread, f.item)) : ["no request of a thread you spawned waits on you"] };
  }
  const t = pick(found, (f) => f.thread.id, request.thread, "thread");
  if ("error" in t) return { ok: false, lines: [t.error] };
  const same = found.filter((f) => f.thread.id === t.value.thread.id);
  const r = pick(same, (f) => f.item.requestId, request.request, "request");
  if ("error" in r) return { ok: false, lines: [r.error] };
  const { thread, item } = r.value;
  const base = { commandId: crypto.randomUUID(), threadId: thread.id, requestId: item.requestId };
  if (request.kind === "question") {
    if (item.kind !== "question") return { ok: false, lines: ["that request is an approval: answer it with --allow or --deny"] };
    if (request.answers.length !== item.questions.length) return { ok: false, lines: [`the request has ${item.questions.length} question${item.questions.length === 1 ? "" : "s"}; give one --choice or --text for each, in order`] };
    await rpc.call("command", { ...base, type: "question.respond", answer: request.answers[0], answers: request.answers });
  } else {
    if (item.kind !== "approval") return { ok: false, lines: ["that request is a question: answer it with --choice or --text"] };
    await rpc.call("command", { ...base, type: "approval.respond", behavior: request.behavior, ...(request.message ? { message: request.message } : {}) });
  }
  return { ok: true, lines: [`answered. Thread ${thread.id.slice(0, 8)} goes on. Stop the turn unless you have other work`] };
}
