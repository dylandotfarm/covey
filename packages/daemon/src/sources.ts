/**
 * The runner of sources (#248, step 5).
 *
 * A source is a command in an extension that prints events. It runs on the
 * watch tick, as `fireTimers` does, and on one machine only: the owner. A key
 * alone could not stop two machines from making one ticket into two threads,
 * because no daemon dials another daemon and so two machines cannot share a
 * list of what they saw. The owner is the machine the reader chose when they
 * installed the extension, and covey never moves it alone.
 *
 * Four rules hold it.
 *
 *  - **The run is a `run` action's run.** It starts only an approved hash, from
 *    a copy of the bytes that were hashed, from an argument list, with a time
 *    limit, with the secrets its manifest names and no others, and what it
 *    prints goes through the redactor of those secrets.
 *  - **One wrong event refuses the whole run**, by name. Nothing is taken from
 *    it: no key is written down and no event is made, so a half-read run can
 *    never hide a ticket.
 *  - **A key is one event, for good.** The owner keeps `source_seen`, so a
 *    ticket that the command prints on every run makes one event, also after
 *    a restart. The keys are written before the events are, as a timer is
 *    written down as fired before it goes: a daemon that stops between the two
 *    loses an event and never makes one twice.
 *  - **The first run records and emits nothing.** It is the rule of
 *    `threadNews`: a reader with nothing to compare against says nothing. It
 *    also makes a change of owner safe, because the new owner starts with an
 *    empty table. `backfill: true` in the manifest changes it.
 */
import type { Db } from "./db.js";
import { runCommand } from "./extensionCommand.js";
import type { Extensions } from "./extensions.js";
import type { SourceDraft } from "./events.js";
import { redactDeep, redactor } from "./redact.js";
import { SOURCE_MAX_OUTPUT_BYTES, readSourceOutput, type PrintedEvent, type SourceDef } from "./sourceConfig.js";

/** What the owner remembers about one source, besides its keys. */
export interface SourceState {
  /** The first good run has happened: later runs emit. */
  firstDone: boolean;
  /** The last attempt, good or bad. A failed source waits its interval like a good one: it is not asked again every tick. */
  lastRunAt?: string;
  /** Why the last run was refused or failed. Cleared by a good run. */
  lastError?: string;
  /** How many events the last good run made. */
  lastEvents?: number;
  /** What an action of one of its events could not do, for a source whose events have no thread to say it in. */
  notice?: string;
}

/** A key that no run has printed for this long is forgotten: a thing that left the list and came back much later is news again. */
export const SEEN_KEEP_MS = 30 * 24 * 3_600_000;

export interface SourceHost {
  db: Db;
  extensions: Extensions;
  now(): number;
  /** Journal the drafts as one batch and run what the rules call for. */
  emit(drafts: SourceDraft[]): Promise<unknown>;
  /** Tell the clients a row changed. */
  changed(): void;
  log(msg: string): void;
}

export class SourceRunner {
  private running = new Set<string>();

  constructor(private host: SourceHost) {}

  /** Run every source of this machine that is due. Returns `<extension>/<source>` for each one it ran. */
  async tick(): Promise<string[]> {
    const ran: string[] = [];
    for (const owned of this.host.extensions.ownedSources()) {
      for (const def of owned.sources) {
        const id = `${owned.name}/${def.id}`;
        if (this.running.has(id) || !this.due(owned.name, def)) continue;
        this.running.add(id);
        try { await this.runOne(owned, def); ran.push(id); } finally { this.running.delete(id); }
      }
    }
    return ran;
  }

  private due(ext: string, def: SourceDef): boolean {
    const last = this.host.db.getSourceState(ext, def.id)?.lastRunAt;
    return !last || Date.parse(last) + def.everyMs <= this.host.now();
  }

  /** Remember what an action could not do, in the row of the source whose event it was. */
  notice(ext: string, sourceId: string, text: string): void {
    const st = this.host.db.getSourceState(ext, sourceId) ?? { firstDone: false };
    this.host.db.putSourceState(ext, sourceId, { ...st, notice: text });
    this.host.changed();
  }

  private async runOne(owned: { name: string; hash: string; scope: { kind: string; pool?: string } }, def: SourceDef): Promise<void> {
    const { db } = this.host;
    const at = new Date(this.host.now()).toISOString();
    const was = db.getSourceState(owned.name, def.id) ?? { firstDone: false };
    const fail = (why: string) => {
      db.putSourceState(owned.name, def.id, { ...was, lastRunAt: at, lastError: why });
      if (was.lastError !== why) this.host.log(`source ${owned.name}/${def.id} failed: ${why}`);
      this.host.changed();
    };
    let scrub = (s: string) => s;
    try {
      const prepared = this.host.extensions.prepareRun({ extension: owned.name, hash: owned.hash }, def.run);
      const own = redactor(prepared.env);
      if (own) scrub = own;
      const out = await runCommand({
        argv: prepared.argv, cwd: prepared.cwd, env: prepared.env, timeoutMs: def.timeoutMs, maxBytes: SOURCE_MAX_OUTPUT_BYTES,
        stdin: JSON.stringify({ extension: owned.name, source: def.id, firstRun: !was.firstDone, now: at }),
      });
      const printed = readSourceOutput(out.stdout);
      if ("error" in printed) return fail(scrub(`${owned.name}/${def.id}: ${printed.error}`));
      await this.take(owned, def, was, at, printed, scrub);
    } catch (e: unknown) {
      fail(scrub(e instanceof Error ? e.message : String(e)));
    }
  }

  private async take(owned: { name: string; scope: { kind: string; pool?: string } }, def: SourceDef, was: SourceState, at: string, printed: PrintedEvent[], scrub: (s: string) => string): Promise<void> {
    const { db } = this.host;
    const keys = [...new Set(printed.map((p) => p.key))];
    const seen = db.seenKeys(owned.name, def.id, keys);
    const first = !was.firstDone;
    const fresh = new Map<string, (typeof printed)[number]>();
    for (const p of printed) if (!seen.has(p.key) && !fresh.has(p.key)) fresh.set(p.key, p);
    const emitNow = !first || def.backfill ? [...fresh.values()] : [];
    // The keys are written down before the events go, in one step with the state.
    db.transaction(() => {
      db.recordSeen(owned.name, def.id, keys, at);
      db.putSourceState(owned.name, def.id, { ...was, firstDone: true, lastRunAt: at, lastEvents: emitNow.length, lastError: undefined });
      db.pruneSeen(owned.name, def.id, new Date(this.host.now() - SEEN_KEEP_MS).toISOString());
    });
    if (first) this.host.log(`source ${owned.name}/${def.id} first run: recorded ${keys.length} key${keys.length === 1 ? "" : "s"}${def.backfill ? `, and made ${emitNow.length} event${emitNow.length === 1 ? "" : "s"} (backfill)` : ", and made no event"}`);
    this.host.changed();
    if (emitNow.length === 0) return;
    const project = owned.scope.kind === "project" ? owned.scope.pool ?? "" : "";
    const drafts: SourceDraft[] = emitNow.map((p) => redactDeep({
      kind: `${owned.name}.${p.kind}`, thread: "" as const, data: p.data, links: p.links, source: owned.name, sourceId: def.id, key: p.key, project,
    }, scrub));
    try { await this.host.emit(drafts); } catch (e: unknown) {
      // The keys are already written down, so these events are lost for good: say so in the row.
      const why = e instanceof Error ? e.message : String(e);
      this.host.log(`source ${owned.name}/${def.id}: could not emit: ${why}`);
      this.notice(owned.name, def.id, `${drafts.length} event${drafts.length === 1 ? "" : "s"} of the run at ${at} were lost: ${why}`);
    }
  }
}
