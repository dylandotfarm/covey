import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandFailed, runCommand } from "./extensionCommand.js";

const node = (code: string) => ["node", "-e", code];

test("the input goes on stdin and the answer comes back on stdout", async () => {
  const r = await runCommand({ argv: node("process.stdin.pipe(process.stdout)"), cwd: process.cwd(), stdin: '{"a":1}' });
  assert.equal(r.stdout, '{"a":1}');
});

test("an argument is one argument: a shell never reads it", async () => {
  const evil = "$(touch /tmp/covey-should-not-exist); `id` ; \"x\"";
  const r = await runCommand({ argv: [...node("process.stdout.write(process.argv[1])"), evil], cwd: process.cwd(), stdin: "" });
  assert.equal(r.stdout, evil);
});

test("a non-zero exit fails with the first line of stderr", async () => {
  await assert.rejects(runCommand({ argv: node("console.error('\\nnot logged in\\nmore'); process.exit(3)"), cwd: process.cwd(), stdin: "" }), (e) => e instanceof CommandFailed && e.message === "not logged in");
  await assert.rejects(runCommand({ argv: node("process.exit(4)"), cwd: process.cwd(), stdin: "" }), /exited with code 4 and said nothing/);
});

test("a command that runs too long is killed, and so is one that prints too much", async () => {
  await assert.rejects(runCommand({ argv: node("setTimeout(() => {}, 60000)"), cwd: process.cwd(), stdin: "", timeoutMs: 200 }), /did not finish in/);
  await assert.rejects(runCommand({ argv: node("process.stdout.write('x'.repeat(5000))"), cwd: process.cwd(), stdin: "", maxBytes: 100 }), /printed more than 100 bytes/);
});

test("a program that is not there says so by name", async () => {
  await assert.rejects(runCommand({ argv: ["covey-no-such-program"], cwd: process.cwd(), stdin: "" }), /could not start covey-no-such-program/);
});

test("the secrets of the manifest reach the command, and the admin key never does", async () => {
  process.env.COVEY_ADMIN_KEY = "admin-secret";
  try {
    const r = await runCommand({ argv: node("process.stdout.write(JSON.stringify([process.env.TOKEN, process.env.COVEY_ADMIN_KEY ?? null]))"), cwd: process.cwd(), stdin: "", env: { TOKEN: "t" } });
    assert.deepEqual(JSON.parse(r.stdout), ["t", null]);
  } finally { delete process.env.COVEY_ADMIN_KEY; }
});

test("the reason holds no control character: an escape in stderr never reaches a terminal", async () => {
  // OSC 52 writes the reader's clipboard. The reason goes to a panel, a note and a row.
  await assert.rejects(runCommand({ argv: node("process.stderr.write('\\u001b]52;c;aGk=\\u0007locked\\r\\n'); process.exit(1)"), cwd: process.cwd(), stdin: "" }), (e) => e instanceof CommandFailed && e.message === "]52;c;aGk= locked");
});

test("a secret value that holds a control character is redacted before the clean", async () => {
  const r = runCommand({ argv: node("process.stderr.write('denied ' + process.env.TOKEN + '\\n'); process.exit(1)"), cwd: process.cwd(), stdin: "", env: { TOKEN: "ab\tcd-9f8e7d" } });
  await assert.rejects(r, (e) => e instanceof CommandFailed && !e.message.includes("cd-9f8e7d") && /^denied \[secret\]$/.test(e.message));
});
