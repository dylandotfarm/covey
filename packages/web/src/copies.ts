/**
 * The conversations of a machine that is away, for the page and the phone.
 *
 * Another machine of the fleet holds a copy. This reads it into the slot of
 * the machine that is away, opens a conversation from it, and goes on with one
 * there when the reader says yes. The rules and the words are `@covey/client`'s;
 * what is the caller's own is the question (`confirm` or `Alert`) and the way
 * to a screen.
 */
import { CONTINUE_WAIT_MS, continueNo, continuePrompt, continueYes, failedLine, findCopy, foldCopy, machineIsAway, sendableAttachments, uuid, type MachineClient } from "@covey/client";
import { isChatProject } from "@covey/protocol";
import { applyThreadSnapshot, composerKey, pendingAttachments, primaryMachine, setPendingAttachments, type MachineSlot, type SendGo, type State, type View } from "./state.js";

export interface CopyDeskHooks {
  schedule(): void;
  fail(e: Error): void;
  /** Put the question to the reader. */
  ask(question: string, yes: string, no: string): Promise<boolean>;
  /** Put a conversation on screen. */
  open(machine: string, threadId: string): void;
  /** Read the open conversation from its own machine again. */
  reload(v: View): void;
  send: SendGo;
}

/** The parts of a `MachineClient` this needs, so a test can stand in for one. */
export type CopyClient = Pick<MachineClient, "state" | "attempts" | "rpc">;

export class CopyDesk {
  private reading = new Set<string>();
  private asking = false;

  constructor(private state: State, private clients: ReadonlyMap<string, CopyClient>, private on: CopyDeskHooks) {}

  /** A machine came or went. */
  follow(slot: MachineSlot): void {
    if (slot.conn !== "connected") {
      if (!this.isAway(slot.key)) return;
      void this.read(slot);
      // It held the copy of another machine that is away: a third machine may hold one too.
      for (const m of this.state.machines.values()) if (m.copy?.key === slot.key) { delete m.copy; void this.read(m); }
      return;
    }
    delete slot.copy;
    const v = this.state.view;
    if (v?.machine === slot.key && v.fromCopy) { v.fromCopy = false; this.on.reload(v); }
    // This machine may hold the copy that one of the others lacks.
    for (const m of this.state.machines.values()) if (!m.copy && this.isAway(m.key)) void this.read(m);
  }

  private isAway(key: string): boolean {
    const c = this.clients.get(key);
    return !!c && machineIsAway(c.state, c.attempts);
  }

  private async read(slot: MachineSlot): Promise<void> {
    const machineId = slot.info?.machineId ?? slot.machineId;
    if (!machineId || slot.copy || this.reading.has(slot.key)) return;
    const near = primaryMachine(this.state)?.key;
    const holders = [...this.clients].flatMap(([key, c]) => (key !== slot.key && c.state === "connected" ? [{ key, local: key === near, rpc: c.rpc.bind(c) }] : []));
    if (holders.length === 0) return;
    this.reading.add(slot.key);
    const found = await findCopy(holders, machineId).finally(() => this.reading.delete(slot.key));
    if (!found || this.clients.get(slot.key)?.state === "connected") return;
    slot.copy = found.held;
    foldCopy(slot, found.shell);
    const v = this.state.view;
    if (v?.machine === slot.key) {
      v.thread ??= slot.threads.get(v.threadId) ?? null;
      if (v.error || v.loading) this.load(v);
      if (this.waits(v)) void this.offer();
    }
    this.on.schedule();
  }

  private waits(v: View): boolean {
    return this.state.outbox.of(v.machine, v.threadId).some((m) => m.state === "waiting");
  }

  /** Read `v` from a copy. False when its own machine answers, or no copy is known. */
  load(v: View): boolean {
    const copy = this.clients.get(v.machine)?.state === "connected" ? undefined : this.state.machines.get(v.machine)?.copy;
    const client = copy && this.clients.get(copy.key);
    if (!copy || !client) return false;
    v.loading = true; v.error = null; v.fromCopy = true;
    client.rpc("copy.thread", { machineId: copy.machineId, threadId: v.threadId, limit: 300 }).then((snap) => {
      // The reader moved on, or the machine is back and its own answer is the one to keep.
      if (this.state.view !== v || !v.fromCopy) return;
      applyThreadSnapshot(v, snap);
      this.on.schedule();
    }).catch((e: Error) => { if (this.state.view === v && v.fromCopy) { v.loading = false; v.error = e.message; this.on.schedule(); } });
    this.on.schedule();
    return true;
  }

  /** A message of the open conversation waits for a machine that is away: ask whether to go on where the copy is. */
  async offer(): Promise<void> {
    const v = this.state.view;
    const slot = v && this.state.machines.get(v.machine);
    if (!v || !slot?.copy || this.asking || !this.waits(v)) return;
    const here = this.state.machines.get(slot.copy.key)?.name ?? slot.copy.key;
    this.asking = true;
    const yes = await this.on.ask(continuePrompt(slot.name, here), continueYes(here), continueNo(slot.name)).finally(() => { this.asking = false; });
    if (yes) await this.goOn(slot, v.threadId, here);
  }

  private async goOn(slot: MachineSlot, id: string, here: string): Promise<void> {
    const copy = slot.copy, client = copy && this.clients.get(copy.key);
    if (!copy || !client) { this.on.fail(new Error(`${slot.name} answers again, so the conversation stays there`)); return; }
    try {
      const { threadId } = await client.rpc("copy.continue", { machineId: copy.machineId, threadId: id }, CONTINUE_WAIT_MS);
      this.putAway(slot, id, { machineId: this.state.machines.get(copy.key)?.info?.machineId ?? "", threadId });
      this.moveDraft(composerKey(slot.key, id), composerKey(copy.key, threadId), { machine: slot.key, id }, { machine: copy.key, id: threadId });
      const messages = this.state.outbox.rehome({ machine: slot.key, threadId: id }, { machine: copy.key, threadId }, uuid);
      if (this.state.view?.machine === slot.key && this.state.view.threadId === id) this.on.open(copy.key, threadId);
      // One after another, so that they arrive in the order they were written.
      for (const m of messages) {
        const why = await this.state.outbox.deliver(m, (x) => this.on.send(x, sendableAttachments(x.attachments)), () => this.on.schedule());
        if (why !== null) this.on.fail(new Error(failedLine(why)));
      }
    } catch (e) { this.on.fail(new Error(`could not continue on ${here}: ${e instanceof Error ? e.message : String(e)}`)); }
  }

  /** The old row leaves the lists now. Its own machine says the same when it is back. */
  private putAway(slot: MachineSlot, id: string, movedTo: { machineId: string; threadId: string }): void {
    const old = slot.threads.get(id);
    if (!old) return;
    slot.threads.set(id, { ...old, movedTo });
    const p = slot.projects.get(old.projectId);
    if (p && isChatProject(p)) slot.projects.set(p.id, { ...p, movedTo: { machineId: movedTo.machineId } });
  }

  private moveDraft(from: string, to: string, a: { machine: string; id: string }, b: { machine: string; id: string }): void {
    const text = this.state.drafts.get(from);
    if (text) { this.state.drafts.set(to, text); this.state.drafts.delete(from); }
    const files = pendingAttachments(this.state, a.machine, a.id);
    if (files.length) { setPendingAttachments(this.state, b.machine, b.id, files); setPendingAttachments(this.state, a.machine, a.id, []); }
    this.state.draftRev++;
  }
}
