/**
 * A forge made of verbs (#251, step 2).
 *
 * `presetForge` gives the `Forge` contract (`forge.ts`) from a *preset*: for
 * each verb, one command that prints JSON. Covey keeps what it decided
 * before: the news, the review, the readiness of a merge, the signature of a
 * comment. This file only does acts, and it joins small verbs where a method
 * needs two (an issue list is many `runIssue`, an item view is `issueItem`
 * and `viewer`).
 *
 * Four rules hold here.
 *  - Every answer is checked against the schema of its verb (`verbs.ts`). A
 *    wrong answer fails with the field that is wrong. It is never a default.
 *  - A verb the preset does not give is a capability the forge does not have,
 *    and covey refuses by name: "this forge has no `upload`".
 *  - A write verb is built into the forge only when the caller asked for the
 *    act (`ForgeOptions.allow…`). A forge made for a read has no write.
 *  - The input goes on stdin as JSON. No value goes into a string that a shell
 *    reads.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ForgeLinks } from "@covey/protocol";
import type { Forge, ForgeKind, ForgeOptions, ItemKind } from "./forge.js";
import { UploadRefused } from "./forge.js";
import { summariseCheck } from "./checks.js";
import { pushBranch, revListIn } from "./git.js";
import { checkAnswer, type Schema } from "./schema.js";
import { unsign } from "./sign.js";
import { VERBS, type Answer, type VerbName } from "./verbs.js";
import { runCommand, CommandFailed, type CommandResult, type CommandSpec } from "../extensionCommand.js";
import { redactDeep, redactor } from "../redact.js";

/** The commands of one forge preset, ready to run. */
export interface Preset {
  /** The extension's name. */
  name: string;
  /** The forge kind: what covey's text says about the forge ("gh" for GitHub's, nothing for local git). */
  kind: ForgeKind;
  /** `built-in` for the one covey ships, else the extension that a person approved. */
  source: "built-in" | "extension";
  /** The verbs the preset gives, each as an argument list whose paths are absolute. */
  verbs: Partial<Record<VerbName, string[]>>;
  /** What every command gets beside the daemon's environment: the secrets the manifest names. */
  env: Record<string, string>;
  /** The addresses of `#N` and `!N` (#282), as templates; `resolveLinks` puts a project's repository in. A refused preset gives none. */
  links?: ForgeLinks;
  /** Set when the extension that provides this forge may not run here. Every verb then fails with this sentence. */
  refused?: string;
}

/** What `callVerb` needs beside the preset. A test hands in a runner that starts nothing. */
export type RunCommand = (spec: CommandSpec) => Promise<CommandResult>;

/** A verb that failed, by name. The message names the preset, the verb, and the reason. */
export class VerbFailed extends Error {
  constructor(readonly verb: VerbName, readonly preset: string, reason: string) {
    super(`the forge verb \`${verb}\` of ${preset} failed: ${reason}`);
  }
}

/** The one place a verb is run: the input as JSON on stdin, the answer checked against its schema. */
export async function callVerb<V extends VerbName>(
  preset: Preset, verb: V, input: Record<string, unknown>, cwd: string, run: RunCommand = runCommand,
): Promise<{ answer: Answer<V>; ms: number }> {
  if (preset.refused) throw new VerbFailed(verb, preset.name, preset.refused);
  const argv = preset.verbs[verb];
  if (!argv) throw new VerbFailed(verb, preset.name, `this forge has no \`${verb}\``);
  // The command holds the secrets its manifest names. Covey removes them from
  // what the command said, as for a `run` action, before the answer goes to a
  // thread, a note or `covey forge test`.
  const own = redactor(preset.env);
  const scrub = (text: string) => (own ? own(text) : text);
  let res: CommandResult;
  try {
    const timeoutMs = (VERBS[verb] as { timeoutMs?: number }).timeoutMs;
    res = await run({ argv, cwd, stdin: JSON.stringify({ verb, ...input }), env: preset.env, ...(timeoutMs ? { timeoutMs } : {}) });
  } catch (e) {
    throw new VerbFailed(verb, preset.name, scrub(e instanceof CommandFailed ? e.message : String((e as Error)?.message ?? e)));
  }
  const checked = checkAnswer(VERBS[verb].answer as Schema<Answer<V>>, res.stdout);
  if (!checked.ok) throw new VerbFailed(verb, preset.name, scrub(checked.error));
  return { answer: own ? redactDeep(checked.value, own) : checked.value, ms: res.ms };
}

/** A forge from a preset, with the writes that `options` allows. */
export function presetForge(options: ForgeOptions, preset: Preset, run: RunCommand = runCommand): Forge {
  const { cwd } = options;
  const call = async <V extends VerbName>(verb: V, input: Record<string, unknown> = {}) => (await callVerb(preset, verb, input, cwd, run)).answer;
  const forge: Forge = {
    kind: preset.kind,
    ...pullRequestReads(call),
    ...itemReads(call, preset),
    async issue(number) { return call("issue", { number }); },
    async baseHead(base) { return call("baseHead", { base }); },
    async repository() { return call("repository"); },
    revList: revListIn(cwd),
  };
  addWrites(forge, options, call, preset);
  return forge;
}

type Call = <V extends VerbName>(verb: V, input?: Record<string, unknown>) => Promise<Answer<V>>;

function pullRequestReads(call: Call): Pick<Forge, "pullRequest" | "pullRequestByNumber" | "reviewComments" | "runPullRequest" | "runIssues"> {
  return {
    pullRequest: (branch) => call("pullRequest", { branch }),
    pullRequestByNumber: (number) => call("pullRequestByNumber", { number }),
    reviewComments: (number) => call("reviewComments", { number }),
    async runPullRequest(branch) {
      const pr = await call("runPullRequest", { branch });
      return pr ? { ...pr, readAt: new Date().toISOString() } : null;
    },
    async runIssues(numbers) {
      const issues: Awaited<ReturnType<Forge["runIssues"]>>["issues"] = [];
      const errors: string[] = [];
      // Six at a time: enough that twenty issues take one round trip's worth of
      // wall clock, few enough that the API does not start refusing.
      for (let i = 0; i < numbers.length; i += 6) {
        const batch = numbers.slice(i, i + 6).map((n) => call("runIssue", { number: n }).then((x) => ({ n, x }), (e: Error) => ({ n, e })));
        for (const r of await Promise.all(batch)) {
          if ("x" in r) issues.push(r.x);
          else errors.push(`#${r.n}: ${r.e.message}`);
        }
      }
      issues.sort((a, b) => a.number - b.number);
      return { issues, error: errors.length ? errors.join(" · ") : null };
    },
  };
}

/** The item view: the forge's facts, and what only covey adds — who reads, when, and the summary of each check. */
function itemReads(call: Call, preset: Preset): Pick<Forge, "itemKind" | "issueItem" | "pullRequestItem"> {
  // The login the forge acts as, read once per forge: the client shows it
  // beside the actions. A preset with no `viewer` verb says nobody.
  let viewer: Promise<string | null> | null = null;
  const login = () => (viewer ??= preset.verbs.viewer ? call("viewer").catch(() => null) : Promise.resolve(null));
  const comments = <C extends { body: string }>(list: C[]): C[] => list.map((c) => ({ ...c, body: unsign(c.body) }));
  return {
    itemKind: (number) => call("itemKind", { number }),
    async issueItem(number) {
      const [item, who] = await Promise.all([call("issueItem", { number }), login()]);
      return item ? { ...item, comments: comments(item.comments), viewer: who, readAt: new Date().toISOString() } : null;
    },
    async pullRequestItem(number) {
      const [item, who] = await Promise.all([call("pullRequestItem", { number }), login()]);
      return item ? { ...item, comments: comments(item.comments), checks: item.checks.map(summariseCheck), viewer: who, readAt: new Date().toISOString() } : null;
    },
  };
}

/** Give `forge` the writes `options` allows, and no other. */
function addWrites(forge: Forge, options: ForgeOptions, call: Call, preset: Preset): void {
  if (options.allowMerge) {
    forge.mergePullRequest = async (number, method) => { await call("merge", { number, method }); };
  }
  if (options.allowCreate) {
    forge.createPullRequest = async (draft) => {
      // Refuse before the push: a branch pushed for a forge that cannot open
      // the pull request is a branch on the remote for nothing.
      if (!preset.verbs.createPullRequest) throw new VerbFailed("createPullRequest", preset.name, "this forge has no `createPullRequest`");
      await pushBranch(options.cwd, draft.branch);
      return call("createPullRequest", { ...draft });
    };
  }
  if (options.allowAttach) forge.uploadAttachment = (file) => upload(call, file);
  if (options.allowComment) {
    const leave = (kind: ItemKind) => (number: number, body: string) => call("comment", { number, kind, body });
    forge.commentPullRequest = leave("pull");
    forge.commentIssue = leave("issue");
  }
  if (options.allowReview) forge.reviewPullRequest = async (number, event, body) => { await call("review", { number, event, body }); };
  if (options.allowClose) {
    forge.closeItem = async (number, kind) => { await call("close", { number, kind }); };
    forge.reopenItem = async (number, kind) => { await call("reopen", { number, kind }); };
  }
}

/**
 * The bytes go to the command as a file, never inline: a video is megabytes,
 * and stdin carries the JSON of the verb. The file is removed when the
 * command ends, whatever it answered.
 */
async function upload(call: Call, file: Parameters<NonNullable<Forge["uploadAttachment"]>>[0]): Promise<{ url: string }> {
  const dir = mkdtempSync(join(tmpdir(), "covey-upload-"));
  try {
    const path = join(dir, "file");
    writeFileSync(path, file.bytes);
    const answer = await call("upload", { path, name: file.name, contentType: file.contentType });
    if ("refused" in answer) throw new UploadRefused(answer.refused.status, answer.refused.body);
    return answer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
