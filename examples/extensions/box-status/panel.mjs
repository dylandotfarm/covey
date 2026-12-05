// A sample panel for covey. It prints one JSON object, a title and rows, and
// nothing else on stdout. Read examples/extensions/box-status/README.md first.
//
// The failure switch: create the file named below and the panel fails with a
// reason on stderr, which covey shows in the panel with the last good rows
// under it. Remove the file to recover. The path is the same on every system
// and holds nothing of this machine's layout.
import { existsSync, statfsSync } from "node:fs";
import { cpus, freemem, homedir, hostname, loadavg, tmpdir, totalmem, uptime } from "node:os";
import { join } from "node:path";

const FAIL_FLAG = join(tmpdir(), "covey-box-status-fail");

if (existsSync(FAIL_FLAG)) {
  console.error(`sample failure: remove ${FAIL_FLAG} to recover`);
  process.exit(1);
}

const GB = 1024 ** 3;
const fix = (n) => Math.round(n * 10) / 10;

// The disk of the home directory: on macOS "/" is a small read-only system volume.
const fs = statfsSync(homedir());
const diskTotal = (fs.blocks * fs.bsize) / GB;
const diskUsed = diskTotal - (fs.bavail * fs.bsize) / GB;

// `freemem` counts cache as used on macOS, so memory reads high there.
const memTotal = totalmem() / GB;
const memUsed = memTotal - freemem() / GB;

const cores = cpus().length;
const load = loadavg()[0];
const perCore = load / cores;
const days = Math.floor(uptime() / 86400);

const rows = [
  { kind: "text", label: "host", text: hostname() },
  { kind: "text", label: "time", text: `${new Date().toISOString().slice(11, 19)} UTC` },
  { kind: "status", label: "up", text: `${days} days`, tone: "ok" },
  // The four tones: ok, warn, error and idle. A panel picks one for each status row.
  { kind: "status", label: "load", text: `${fix(load)} on ${cores} cores`, tone: perCore < 0.5 ? "ok" : perCore < 1 ? "warn" : "error" },
  // A meter is a value out of a max. `text` is what a client writes beside the bar.
  { kind: "meter", label: "disk", value: fix(diskUsed), max: fix(diskTotal), text: `${fix(diskUsed)} of ${fix(diskTotal)} GB` },
  { kind: "meter", label: "memory", value: fix(memUsed), max: fix(memTotal), text: `${fix(memUsed)} of ${fix(memTotal)} GB` },
  { kind: "status", label: "tone ok", text: "everything is fine", tone: "ok" },
  { kind: "status", label: "tone warn", text: "a sample warning", tone: "warn" },
  { kind: "status", label: "tone error", text: "a sample error", tone: "error" },
  { kind: "status", label: "tone idle", text: "a sample idle state", tone: "idle" },
  { kind: "text", label: "wrap", text: "This row is long on purpose. It shows how a client wraps text that does not fit on one line of a narrow phone screen, and whether the label stays clear of it." },
  { kind: "link", link: { kind: "other", label: "covey on GitHub", url: "https://github.com/dylandotfarm/covey" } },
];

console.log(JSON.stringify({ title: "Box status", rows }));
