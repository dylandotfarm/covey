/**
 * The runner of panels (#249).
 *
 * A panel is a source that prints state, not events. It reuses what a source
 * has: the approved hash, a copy of the bytes that were hashed, an argument
 * list, a time limit, the secrets its manifest names and no others, and the
 * owner machine. It runs on the watch tick and on one machine only, the owner;
 * every other machine of the scope holds the record and says "runs on <owner>".
 *
 * Four rules hold it.
 *
 *  - **A wrong answer is no answer.** The rows are checked whole, by name.
 *    The last good answer stays, and the panel says why the new one did not
 *    come: a failure shows its reason and never an empty box (#132).
 *  - **The last answer is kept in the owner's database**, so a client that
 *    connects later is sent it at once, and so is one that connects after a
 *    restart.
 *  - **A refresh is a run now.** A rule's `refresh` action asks for one, and it
 *    shares the interval's lock: a refresh that arrives during a run asks for
 *    one more run after it, so the answer is never older than the event.
 *  - **A panel reads the journal of this machine** when its manifest asks for
 *    kinds. It never reads another machine's: no daemon dials a daemon.
 */
import type { JournalEntry, PanelAnswer } from "@covey/protocol";
import type { Db } from "./db.js";
import { firstLine, runCommand } from "./extensionCommand.js";
import type { Extensions } from "./extensions.js";
import { PANEL_MAX_OUTPUT_BYTES, readPanelOutput, type PanelDef } from "./panelConfig.js";
import { redactDeep, redactor } from "./redact.js";

/** What the owner remembers about one panel. */
export interface PanelStored {
  /** The last good answer. */
  answer?: PanelAnswer;
  /** The hash of the files that made `answer` or `lastError`. An answer of other files is not this panel's: it is due at once and shown as waiting. */
  hash?: string;
  /** When it was made. */
  at?: string;
  /** The last attempt, good or bad. A failed panel waits its interval like a good one. */
  lastRunAt?: string;
  /** Why the last run failed. Cleared by a good run. */
  lastError?: string;
}

export interface PanelHost {
  db: Db;
  extensions: Extensions;
  now(): number;
  /** The newest events of one kind in this machine's journal. */
  journal(kind: string, limit: number): JournalEntry[];
  /** The views changed: tell the clients. */
  changed(): void;
  log(msg: string): void;
}

/** How a `refresh` ended, in the words of an action's outcome. */
export type RefreshResult = { state: "done" | "skipped" | "failed"; detail: string };

export class PanelRunner {
  private running = new Map<string, Promise<void>>();
  private again = new Set<string>();

  constructor(private host: PanelHost) {}

  /** Run every panel of this machine that is due. Returns `<extension>/<panel>` for each one it ran. */
  async tick(): Promise<string[]> {
    const due: { name: string; id: string }[] = [];
    for (const owned of this.host.extensions.ownedPanels()) {
      for (const def of owned.panels) if (this.due(owned.name, owned.hash, def)) due.push({ name: owned.name, id: def.id });
    }
    // At once and together: a panel that hangs until its time limit must not hold back the others, or the sources behind them.
    await Promise.all(due.map((d) => this.run(d.name, d.id)));
    return due.map((d) => `${d.name}/${d.id}`);
  }

  private due(ext: string, hash: string, def: PanelDef): boolean {
    const st = this.host.db.getPanelState(ext, def.id);
    if (!st?.lastRunAt || st.hash !== hash) return true;
    return Date.parse(st.lastRunAt) + def.everyMs <= this.host.now();
  }

  /** A rule's `refresh`: run the panel now. On a machine that is not the owner it runs nothing and says where it runs. */
  async refresh(ext: string, id: string): Promise<RefreshResult> {
    const owned = this.host.extensions.ownedPanels().find((o) => o.name === ext);
    const def = owned?.panels.find((p) => p.id === id);
    if (!def) {
      const info = this.host.extensions.list().find((e) => e.name === ext)?.panels?.find((p) => p.id === id);
      if (info && !info.runsHere) return { state: "skipped", detail: `the panel ${ext}/${id} runs on ${info.owner.name}, and this machine does not run it` };
      return { state: "skipped", detail: info ? `the panel ${ext}/${id} does not run here: ${info.reason ?? info.state}` : `no panel ${ext}/${id} on this machine` };
    }
    await this.run(ext, id);
    const st = this.host.db.getPanelState(ext, id);
    return st?.lastError ? { state: "failed", detail: st.lastError } : { state: "done", detail: `refreshed ${ext}/${id}` };
  }

  private run(ext: string, id: string): Promise<void> {
    const key = `${ext}/${id}`;
    const was = this.running.get(key);
    if (was) { this.again.add(key); return was; }
    const p = (async () => {
      try {
        do { this.again.delete(key); await this.runOne(ext, id); } while (this.again.has(key));
      } finally { this.running.delete(key); }
    })();
    this.running.set(key, p);
    return p;
  }

  private async runOne(ext: string, id: string): Promise<void> {
    const { db } = this.host;
    const owned = this.host.extensions.ownedPanels().find((o) => o.name === ext);
    const def = owned?.panels.find((p) => p.id === id);
    if (!owned || !def) return;
    const at = new Date(this.host.now()).toISOString();
    const was = db.getPanelState(ext, id) ?? {};
    let scrub = (s: string) => s;
    const fail = (raw: string) => {
      // A reason may quote what the command printed: one line, and no control character reaches a terminal.
      // Redact first: a secret value that holds a control character matches only before the clean.
      const why = firstLine(scrub(raw)) || "it failed and said nothing";
      db.putPanelState(ext, id, { ...was, hash: owned.hash, lastRunAt: at, lastError: why });
      if (was.lastError !== why) this.host.log(`panel ${ext}/${id} failed: ${why}`);
      this.host.changed();
    };
    try {
      const prepared = this.host.extensions.prepareRun({ extension: ext, hash: owned.hash }, def.run);
      const own = redactor(prepared.env);
      if (own) scrub = own;
      const out = await runCommand({
        argv: prepared.argv, cwd: prepared.cwd, env: prepared.env, timeoutMs: def.timeoutMs, maxBytes: PANEL_MAX_OUTPUT_BYTES,
        stdin: JSON.stringify({ extension: ext, panel: id, now: at, ...(def.reads ? { events: this.events(def) } : {}) }),
      });
      const printed = readPanelOutput(out.stdout);
      if ("error" in printed) return fail(`${ext}/${id}: ${printed.error}`);
      const answer = redactDeep(printed, scrub);
      db.putPanelState(ext, id, { answer, hash: owned.hash, at, lastRunAt: at });
      this.host.changed();
    } catch (e: unknown) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }

  /** The newest events of the kinds the panel asked for, newest first. The journal is redacted already. */
  private events(def: PanelDef): unknown[] {
    const reads = def.reads!;
    return reads.kinds
      .flatMap((k) => this.host.journal(k, reads.limit).map((e) => e.event))
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, reads.limit);
  }
}
