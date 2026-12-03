/**
 * `claude update`, run from a machine's control panel.
 *
 * `Updater` in another hat, as `AppBuilder` is: the same step record, the same
 * bounded output, the same one-run-at-a-time rule, the same broadcast to every
 * client. Two steps:
 *
 * - **update** runs `claude update` with the `claude` covey runs. Claude Code
 *   updates itself in place, so this is the same act as in a terminal.
 * - **verify** asks that `claude` for its version again, which is the number
 *   the reader pressed the row to change.
 *
 * No restart. Covey finds the `claude` again for every session (`sdk.ts`), so
 * the next session runs the new version and a turn that runs now is left alone.
 */
import { randomUUID } from "node:crypto";
import type { ClaudeInstallRun, MachineId, UpdateStep } from "@covey/protocol";
import { runClaudeUpdate, versionOf } from "./claudeBinary.js";
import { currentClaude } from "./sdk.js";
import { tail } from "./update.js";

type Emit = (run: ClaudeInstallRun) => void;

/** Owns the one `claude update` that may be in flight on this machine. */
export class ClaudeUpdater {
  private listeners = new Set<Emit>();
  /** The run in flight, or the last one that finished. */
  current: ClaudeInstallRun | null = null;
  private pending: Promise<void> = Promise.resolve();

  /**
   * `onDone` hears the version after a run that succeeded, so the machine can
   * tell its clients without a restart.
   */
  constructor(private machineId: MachineId, private log: (m: string) => void, private onDone?: () => void) {}

  on(l: Emit): () => void {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }

  private emit() {
    if (!this.current) return;
    const snapshot = structuredClone(this.current);
    for (const l of this.listeners) l(snapshot);
  }

  /**
   * Start `claude update`. Answers at once; the work runs in the background
   * and reports through `on()`. A call while one runs returns that run.
   */
  start(): ClaudeInstallRun {
    if (this.current?.state === "running") return structuredClone(this.current);
    const { path, reason } = currentClaude();
    this.current = {
      id: randomUUID(), machineId: this.machineId, state: "running", path,
      steps: [
        step("install", "update", path ? `${path} update` : "claude update"),
        step("verify", "verify", path ? `${path} --version` : "claude --version"),
      ],
      startedAt: new Date().toISOString(), finishedAt: null, error: null, version: null,
    };
    this.pending = path ? this.run(path) : Promise.resolve(this.fail(reason ?? "there is no `claude` on this machine"));
    return structuredClone(this.current);
  }

  /** Start and wait. For a test. */
  async runToCompletion(): Promise<ClaudeInstallRun> {
    this.start();
    await this.pending;
    return structuredClone(this.current!);
  }

  private fail(message: string) {
    const u = this.current!;
    u.state = "failed";
    u.error = message;
    u.finishedAt = new Date().toISOString();
    for (const s of u.steps) {
      if (s.status === "pending") s.status = "skipped";
      else if (s.status === "running") s.status = "failed";
    }
    this.log(`claude update failed: ${message}`);
    this.emit();
  }

  private async run(path: string) {
    const u = this.current!;
    const [update, verify] = u.steps as [UpdateStep, UpdateStep];
    update.status = "running";
    this.emit();
    try {
      update.output = tail(await runClaudeUpdate(path));
      update.status = "ok";
      update.exitCode = 0;
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      update.output = tail([err.stdout, err.stderr, err.message].filter(Boolean).join("\n"));
      return this.fail(firstLine(err.stderr) ?? err.message ?? String(e));
    }
    verify.status = "running";
    this.emit();
    u.version = await versionOf(path);
    if (!u.version) return this.fail(`${path} did not report a version after the update`);
    verify.status = "ok";
    verify.note = `Claude Code ${u.version}`;
    u.state = "succeeded";
    u.finishedAt = new Date().toISOString();
    this.log(`claude update: ${path} is at ${u.version}`);
    this.emit();
    this.onDone?.();
  }
}

function firstLine(s: unknown): string | null {
  return typeof s === "string" ? s.trim().split("\n")[0] || null : null;
}

function step(name: UpdateStep["name"], label: string, command: string): UpdateStep {
  return { name, label, command, status: "pending", output: "", exitCode: null };
}
