/**
 * `covey admin chat move --to <machine>` (#270): the covey chat moves itself
 * to another machine of its fleet.
 *
 * The reader says "move yourself to box" *inside the chat's turn*, so the chat
 * is busy at the one moment it decides, and a move of a busy thread is
 * refused: the export would miss the answer that is still being written. No
 * daemon dials a daemon either, so the daemon cannot do the move when the
 * turn ends. The CLI is the client that holds the fleet's tokens, so:
 *
 *  1. The command checks everything it can (the target answers, is in this
 *     fleet, holds no chat), asks the reader in the chat, and only then
 *  2. starts itself again in the background (`--finish`, `AdminEnv.defer`) and
 *     returns, so the turn can end.
 *  3. The background step waits until the chat is idle, checks again, and
 *     moves it. It holds no state: when it dies the chat is whole where it
 *     was, and nothing has been copied yet.
 *
 * A failure in the background step is sent to the chat as a message, because
 * nobody reads the output of a process that nothing started.
 */
import { moveChat, planChatMove, type ChatCall, type ChatMovePlan, type ChatSide } from "@covey/client";
import { PROTOCOL_VERSION, threadIsBusy, type Command, type MachineInfo, type PeerMachine } from "@covey/protocol";
import { ADMIN_CLIENT, dialPeer, readSnapshot, type AdminEnv, type Reached } from "./admin.js";
import type { LoopOutcome, Rpc } from "./loop.js";

/** How the background step waits for the chat's turn to end. */
export interface ChatWait { pollMs: number; maxMs: number; settled: number }
export const CHAT_WAIT: ChatWait = { pollMs: 2000, maxMs: 30 * 60_000, settled: 2 };

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One side of the move, as the plan reads it. */
async function sideOf(name: string, rpc: Rpc, info: MachineInfo): Promise<ChatSide> {
  const snap = await readSnapshot(rpc);
  return { name, machineId: info.machineId, fleet: info.settings?.fleet, projects: snap.projects, threads: snap.threads };
}

/**
 * The machine `--to` names, in this fleet or not: a machine of another fleet
 * is *refused by name* here, where `--on` would only say it knows no such
 * machine, because the reader asked for this one and should be told why not.
 */
async function reachTarget(here: Rpc, info: MachineInfo, name: string, connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[]): Promise<Reached | { error: string }> {
  const want = name.toLowerCase();
  if (info.name.toLowerCase() === want) return { error: `the covey chat is already on ${info.name}` };
  const access = (await here.call("machine.access", {})) as { peers?: PeerMachine[]; fleet?: PeerMachine[] };
  const peers = (access.peers ?? access.fleet ?? []).filter((p) => p.machineId !== info.machineId);
  const peer = peers.find((p) => p.name.toLowerCase() === want);
  if (!peer) return { error: `this machine knows no machine called ${name}. It knows ${peers.map((p) => p.name).join(", ") || "no other machine"}. Nothing was changed` };
  const got = await dialPeer(peer, connect, budgetMs, opened);
  if ("why" in got) return { error: `${got.name} did not answer: ${got.why}. Nothing was changed` };
  return got;
}

/** `covey admin chat move`. `here` holds the admin tier of the chat's own machine. */
export async function runChatMove(
  req: { to: string; finish?: boolean; token?: string }, here: Rpc, info: MachineInfo, env: AdminEnv,
  connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[], wait: ChatWait = CHAT_WAIT,
): Promise<LoopOutcome> {
  // The background step has nobody to read its output, so its refusal goes to the chat.
  const refuse = (why: string) => (req.finish ? tell(here, undefined, req.to, why, env) : Promise.resolve<LoopOutcome>({ ok: false, lines: [why] }));
  const target = await reachTarget(here, info, req.to, connect, budgetMs, opened);
  if ("error" in target) return await refuse(target.error);
  const plan = planChatMove(await sideOf(info.name, here, info), await sideOf(target.name, target.rpc, target.info), env.threadId);
  if ("error" in plan) return await refuse(plan.error);
  const to = target.info.machineId;
  let token = req.token;
  if (!req.finish) {
    // The reader answers while the turn is live, and a no stops it here. Their
    // yes comes back as a token for this chat and this target, which the
    // daemon checks before it deletes anything (#270).
    const answer = (await here.call("admin.ask", { ...oneLine(plan.summary), command: { type: "project.delete", projectId: plan.project.id } satisfies Command, grantMove: { to } })) as { token?: string };
    token = answer.token;
    if (!token) return { ok: false, lines: ["this machine's daemon is older than the move of the covey chat and gave no token. Update it, then ask again"] };
    if (plan.busy) return deferred(req.to, plan, env, info.name, token);
  } else {
    // Refused before anything is copied, and before the wait.
    if (!token) return await refuse("covey admin chat move --finish needs the token that the reader's yes made");
    try { await here.call("chat.moveToken", { token, to }); } catch (e) { return await refuse(said(e)); }
    const gone = await waitForIdle(here, plan.thread.id, wait);
    if (gone) return await tell(here, plan, req.to, gone);
  }
  return await perform(here, info, target, env, connect, opened, req.to, token!);
}

/** Start the background step, and say what the chat does next. */
function deferred(to: string, plan: ChatMovePlan, env: AdminEnv, from: string, token: string): LoopOutcome {
  if (!env.defer) return { ok: false, lines: [`the covey chat is working, and a move waits for the turn to end, which this command cannot do here. Ask again when the chat is idle`] };
  env.defer(["admin", "chat", "move", "--to", to, "--finish", "--token", token]);
  return { ok: true, lines: [
    `The reader said yes. The covey chat moves from ${from} to ${to} when this turn ends.`,
    `End your turn now with one sentence that says so, and send nothing more: ${from}'s copy of this conversation is deleted once ${to} holds it.`,
    `If the move fails, a message arrives here that says why.`,
  ] };
}

/**
 * Wait until the chat has stood idle for `settled` polls in a row, so a queued
 * message or a task that wakes it is seen. Null when it is idle, else why not.
 */
async function waitForIdle(here: Rpc, threadId: string, w: ChatWait): Promise<string | null> {
  const end = Date.now() + w.maxMs;
  let still = 0;
  while (Date.now() < end) {
    const snap = await readSnapshot(here);
    const t = snap.threads.find((x) => x.id === threadId);
    if (!t || t.archivedAt || t.movedTo) return "the chat is gone from this machine, so there is nothing to move";
    still = threadIsBusy(t) ? 0 : still + 1;
    if (still >= w.settled) return null;
    await new Promise((r) => setTimeout(r, w.pollMs));
  }
  return `the chat was still working after ${Math.round(w.maxMs / 60000)} minutes`;
}

/** The move, on connections that name no thread: the delete goes by the plain route. */
async function perform(here: Rpc, info: MachineInfo, target: Reached, env: AdminEnv, connect: (url: string) => Promise<Rpc>, opened: Rpc[], to: string, token: string): Promise<LoopOutcome> {
  const plain = await connect(`ws://127.0.0.1:${env.port}`);
  opened.push(plain);
  await plain.call("hello", { protocolVersion: PROTOCOL_VERSION, client: ADMIN_CLIENT });
  // Planned again on what the machines hold now: the reader's yes was for this move, not for any.
  const plan = planChatMove(await sideOf(info.name, plain, info), await sideOf(target.name, target.rpc, target.info), env.threadId);
  if ("error" in plan) return await tell(here, undefined, to, plan.error, env);
  const call = (r: Rpc): ChatCall => ({ call: (m, p) => r.call(m, p) });
  try {
    const moved = await moveChat(call(plain), call(target.rpc), plan, { from: info.name, to: target.name }, () => plain.call("chat.moveToken", { token, to: target.info.machineId, delete: true }));
    return { ok: true, lines: [`moved the covey chat from ${info.name} to ${target.name}, where it is ${moved.threadId.slice(0, 8)}, with ${moved.files} file${moved.files === 1 ? "" : "s"}`] };
  } catch (e) {
    return await tell(here, plan, to, said(e), env);
  }
}

/** A failure of the background step goes to the chat as a message, and out as the result. */
async function tell(here: Rpc, plan: ChatMovePlan | undefined, to: string, why: string, env?: AdminEnv): Promise<LoopOutcome> {
  const text = `The move of the covey chat to ${to} did not happen: ${why}`;
  const id = plan?.thread.id ?? env?.threadId;
  if (id) {
    try { await here.call("admin.command", { command: { type: "turn.send", threadId: id, turnId: crypto.randomUUID(), text } satisfies Command }); } catch { /* the chat may be gone */ }
  }
  return { ok: false, lines: [text] };
}

/** The first sentence as the prompt's one line, and the rest folded under it (#331). */
export function oneLine(text: string): { summary: string; details?: string } {
  const at = text.search(/\.\s/);
  return at < 0 ? { summary: text } : { summary: text.slice(0, at), details: text.slice(at + 2).trim() };
}
