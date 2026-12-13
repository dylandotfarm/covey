import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Db } from "./db.js";

/**
 * The questions that ask across every thread's items must read an index and
 * never the table. The watch tick asks one of them every 15 seconds. On the
 * box the table held 270 MB, and with a busy disk the scan held the daemon's
 * one thread for minutes, so every client called the machine gone.
 *
 * The queries are read from the source, so a query that changes its WHERE
 * and loses the index fails here.
 */
const src = (f: string) => readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), "utf8");

function queryWith(file: string, marker: string): string {
  const text = src(file);
  const at = text.indexOf(marker);
  assert.ok(at >= 0, `${file} no longer has the query that ${marker} finds`);
  const open = text.lastIndexOf("prepare(", at) + "prepare(".length;
  const start = open + text.slice(open).search(/["`]/);
  const end = text.indexOf(text[start]!, start + 1);
  return text.slice(start + 1, end);
}

function plan(db: Db, sql: string): string {
  const args = (sql.match(/\?/g) ?? []).map(() => "x");
  return (db.sql.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
    .map((r) => r.detail).join(" | ");
}

test("the questions across every thread read an index, not the items table", () => {
  const dir = mkdtempSync(join(tmpdir(), "covey-dbindex-"));
  try {
    const db = new Db(dir);
    const cases: [string, string, string][] = [
      ["engine.ts", "'$.route.state') = 'supervisor'\",", "items_pending"],
      ["engine.ts", "'$.toolName') = 'covey admin'", "items_pending"],
      ["engine.ts", "SELECT COUNT(*) AS n FROM items", "items_pending"],
      ["db.ts", "json_extract(json,'$.kind')='shell'", "items_running"],
    ];
    for (const [file, marker, index] of cases) {
      const sql = queryWith(file, marker);
      const p = plan(db, sql);
      assert.match(p, new RegExp(`USING INDEX ${index}`), `${sql}\n  plan: ${p}`);
    }
    db.sql.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
