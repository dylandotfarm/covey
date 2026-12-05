/**
 * Panels over the wire (#249): a real daemon, a real socket, and the pushes.
 *
 * `panels.test.ts` in `src` holds the engine's rules. This holds what only a
 * socket can show: a client that connects later is sent the last answer at
 * once, as a `panel.updated` push that arrives before it has asked for anything.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PanelView } from "@covey/protocol";
import { startDaemon, stopAll, tempDir } from "./daemons.js";

after(stopAll);

const PANEL_SH = `#!/bin/sh
n=$(find "$1" -type f | wc -l | tr -d ' ')
if [ "$n" -gt 0 ]; then tone=ok; else tone=idle; fi
printf '{"rows":[{"kind":"text","label":"time","text":"%s"},{"kind":"text","label":"files","text":"%s"},{"kind":"status","label":"folder","text":"%s","tone":"%s"}]}' "$(date +%H:%M:%S)" "$n" "$([ "$n" -gt 0 ] && echo "has files" || echo empty)" "$tone"
`;

class Conn {
  private answers = new Map<number, (v: { ok: boolean; result?: unknown; error?: { message: string } }) => void>();
  private id = 0;
  /** Every `panel.updated` push, in the order it arrived. */
  panels: PanelView[][] = [];
  private constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.push === "panel.updated") { this.panels.push(m.panels); return; }
      this.answers.get(m.id)?.(m);
    };
  }
  static async open(port: number): Promise<Conn> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const c = new Conn(ws);
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("connection refused")); });
    assert.equal((await c.call("hello", { protocolVersion: 1, client: "covey-tui" })).ok, true);
    return c;
  }
  call(method: string, params: unknown) { const id = ++this.id; return new Promise<{ ok: boolean; result?: any; error?: { message: string } }>((res) => { this.answers.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  close() { this.ws.close(); }
  async until(fn: () => boolean, what: string, ms = 20_000) {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}; pushes: ${JSON.stringify(this.panels.at(-1))}`); await new Promise((r) => setTimeout(r, 20)); }
  }
}

const mine = (c: Conn) => c.panels.at(-1)?.find((p) => p.id === "files");

test("a client that connects later gets the last answer at once, with no request", async () => {
  const home = tempDir("covey-panels-wire-");
  const folder = join(home, "folder");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "a.txt"), "x");
  const dir = join(home, "extensions", "files");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "covey-extension.json"), JSON.stringify({ name: "files", panels: [{ id: "files", title: "Folder", place: "sidebar", run: ["./panel.sh", folder], every: "1h" }] }));
  writeFileSync(join(dir, "panel.sh"), PANEL_SH);
  chmodSync(join(dir, "panel.sh"), 0o755);
  const d = await startDaemon({ name: "panels", home });
  const first = await Conn.open(d.port);
  try {
    assert.deepEqual(first.panels.at(-1), [], "a machine with no extension sends an empty list at once");
    const saved = await first.call("extension.save", { name: "files", scope: { kind: "covey" }, rev: null });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const approved = await first.call("extension.approve", { name: "files", hash: saved.result.hash, rev: saved.result.rev });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    await first.until(() => mine(first)?.state === "ok", "the first answer");
    assert.deepEqual(mine(first)!.rows.map((r) => (r.kind === "text" || r.kind === "status" ? r.text : "")).slice(1), ["1", "has files"]);

    // A second client: the answer is the first thing it is sent, before it asks for anything.
    const late = await Conn.open(d.port);
    try {
      await late.until(() => late.panels.length > 0, "the push on connect", 2000);
      const v = mine(late)!;
      assert.equal(v.state, "ok");
      assert.equal(v.rows.length, 3);
      assert.equal(v.runsHere, true);
      assert.deepEqual((await late.call("panel.list", {})).result.panels.map((p: PanelView) => p.id), ["files"]);
    } finally { late.close(); }
  } finally { first.close(); }
});
