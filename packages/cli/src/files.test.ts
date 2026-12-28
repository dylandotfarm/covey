/** `covey files`: which machines take part in a sync, and what the agent reads back. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project, SharedManifest, SharedRef } from "@covey/protocol";
import type { Rpc } from "./loop.js";
import { parseFilesArgs, runFiles } from "./files.js";

const parse = (line: string) => parseFilesArgs(line.split(" "));

test("each spelling asks for what it says", () => {
  assert.deepEqual(parse("files"), { request: { kind: "list" } });
  assert.deepEqual(parse("files sync"), { request: { kind: "sync", scopes: ["fleet", "covey"] } });
  assert.deepEqual(parse("files sync --project --port 3799"), { request: { kind: "sync", scopes: ["project"] } });
  for (const [line, why] of [["files push", /does not know push/], ["files --fleet", /go with `covey files sync`/], ["files sync now", /does not take now/], ["files --all", /does not know --all/]] as const) {
    const r = parse(line);
    assert.ok("error" in r && why.test(r.error), line);
  }
});

interface Fake { id: string; fleet?: string; files: Record<string, Record<string, string>>; projects?: string[]; down?: boolean; old?: boolean }

/** Machines that hold text files in memory, where the hash of a file is its text. */
function fleet(here: Fake, peers: Fake[]) {
  const agreed = new Map<string, Record<string, string>>();
  const serve = (m: Fake): Rpc => ({
    close: () => {},
    call: async (method, params) => {
      const p = params as SharedRef & { peer: string; path: string; bytes: string | null; expect: string | null; agreed: Record<string, string>; threadId?: string };
      const box = m.files[p.scope] ??= {};
      const key = `${m.id}/${p.scope}/${p.peer}`;
      switch (method) {
        case "hello": return { machineId: m.id, name: m.id, settings: { fleet: m.fleet ?? null } };
        case "machine.access": return { peers: peers.map((x) => ({ name: x.id, url: `ws://${x.id}`, machineId: x.id })) };
        case "shell.snapshot": return { projects: (m.projects ?? []).map((localId) => ({ id: `${m.id}-${localId}`, kind: "local", localId }) as unknown as Project) };
        case "shared.folders": return { folders: [...(p.threadId ? [{ scope: "project", projectId: `${m.id}-notes`, name: "notes", path: "/s/p", files: 0 }] : []), { scope: "fleet", name: "work", path: "/s/f", files: 1 }, { scope: "covey", name: "", path: "/s/c", files: 2 }] };
      }
      if (m.old) throw new Error(`unknown method ${method}`);
      switch (method) {
        case "shared.manifest": return { files: Object.entries(box).map(([path, hash]) => ({ path, hash, size: 1 })), skipped: [], agreed: agreed.get(key) ?? {}, state: "" } satisfies SharedManifest;
        case "shared.read": return { bytes: box[p.path], hash: box[p.path], executable: false };
        case "shared.write":
          if ((box[p.path] ?? null) !== p.expect) throw new Error("changed");
          if (p.bytes === null) delete box[p.path]; else box[p.path] = p.bytes;
          return null;
        case "shared.agree": agreed.set(key, p.agreed); return null;
        default: throw new Error(`unknown method ${method}`);
      }
    },
  });
  const connect = async (url: string): Promise<Rpc> => {
    const m = url.includes("127.0.0.1") ? here : peers.find((x) => url === `ws://${x.id}`)!;
    if (m.down) throw new Error("connection refused");
    return serve(m);
  };
  return (line: string, threadId?: string) => {
    const r = parse(line);
    assert.ok("request" in r);
    return runFiles(r.request, { threadId, port: 1 }, { connect });
  };
}

test("the covey folder goes to every machine, and the fleet folder stays in its fleet", async () => {
  const mac: Fake = { id: "mac", fleet: "work", files: { fleet: { f: "1" }, covey: { c: "1" } } };
  const box: Fake = { id: "box", fleet: "Work", files: {} };
  const home: Fake = { id: "home", files: {} };
  const out = await fleet(mac, [box, home])("files sync");
  assert.ok(out.ok, out.lines.join("\n"));
  assert.deepEqual([box.files.fleet, box.files.covey], [{ f: "1" }, { c: "1" }]);
  assert.deepEqual([home.files.fleet, home.files.covey], [undefined, { c: "1" }]);
});

test("what the last machine gave reaches the first one in the same sync", async () => {
  const a: Fake = { id: "a", files: { covey: {} } };
  const b: Fake = { id: "b", files: { covey: {} } };
  const c: Fake = { id: "c", files: { covey: { "new.md": "1" } } };
  await fleet(a, [b, c])("files sync --covey");
  assert.deepEqual(b.files.covey, { "new.md": "1" });
});

test("a project folder goes only to a machine that holds the project", async () => {
  const a: Fake = { id: "a", files: { project: { x: "1" } }, projects: ["notes"] };
  const b: Fake = { id: "b", files: {}, projects: ["notes"] };
  const c: Fake = { id: "c", files: {}, projects: ["other"] };
  const run = fleet(a, [b, c]);
  assert.ok((await run("files sync --project", "t1")).ok);
  assert.deepEqual([b.files.project, c.files.project], [{ x: "1" }, undefined]);
  const none = await run("files sync --project");
  assert.ok(!none.ok && /needs a covey thread/.test(none.lines[0]!));
});

test("a machine that sleeps is named, and one with an older covey says so", async () => {
  const a: Fake = { id: "a", files: { covey: { x: "1" } } };
  const out = await fleet(a, [{ id: "nap", files: {}, down: true }, { id: "old", files: {}, old: true }])("files sync --covey");
  const text = out.lines.join("\n");
  assert.equal(out.ok, false);
  assert.match(text, /nap did not answer \(connection refused\)/);
  assert.match(text, /old runs an older covey/);
});
