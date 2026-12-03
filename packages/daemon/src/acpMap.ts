import type { ApprovalItem, Attachment, PermissionMode, SlashCommandInfo, ToolCallItem } from "@covey/protocol";
import type { ApprovalAnswer } from "./agentSession.js";
import { attachmentBlocks } from "./attachments.js";

/**
 * The parts of the Agent Client Protocol (v1) covey reads and writes (#250),
 * and the pure rules that turn one side's words into the other's. Covey names
 * the types itself rather than load an SDK: the wire is a handful of JSON
 * shapes, and every field the agent may leave out is optional here.
 */

export const ACP_PROTOCOL_VERSION = 1;

/** The code an agent answers with when it wants a login first. */
export const AUTH_REQUIRED = -32000;

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string | null }
  | { type: "resource_link"; uri: string; name: string }
  | { type: "resource"; resource: { uri: string; text?: string } }
  | { type: "audio"; data: string; mimeType: string };

export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpToolContent =
  | { type: "content"; content: AcpContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

/** A `tool_call`, or a `tool_call_update` in which only the id is certain. */
export interface AcpToolCall {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | null;
  status?: AcpToolStatus | null;
  content?: AcpToolContent[] | null;
  locations?: { path: string; line?: number | null }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

export interface AcpMode { id: string; name: string; description?: string | null }
export interface AcpModeState { currentModeId: string; availableModes: AcpMode[] }

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string | null;
  type: "select" | "boolean";
  currentValue?: string | boolean;
  options?: ({ value: string; name: string } | { group: string; name: string; options: { value: string; name: string }[] })[];
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  sessionCapabilities?: { systemPrompt?: unknown; resume?: unknown } | null;
}

export interface AcpInitializeResponse {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: { id: string; name: string }[];
  agentInfo?: { name: string; title?: string | null; version: string } | null;
}

export interface AcpSessionResponse {
  sessionId?: string;
  modes?: AcpModeState | null;
  configOptions?: AcpConfigOption[] | null;
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export type AcpSessionUpdate =
  | { sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"; content: AcpContentBlock }
  | ({ sessionUpdate: "tool_call" | "tool_call_update" } & AcpToolCall)
  | { sessionUpdate: "plan"; entries: { content: string; priority: string; status: "pending" | "in_progress" | "completed" }[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: { name: string; description?: string; input?: { hint?: string } | null }[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "config_option_update"; configOptions: AcpConfigOption[] }
  | { sessionUpdate: string; [k: string]: unknown };

/** The longest tool output a timeline item keeps, as the Claude backend keeps. */
const MAX_OUTPUT = 20_000;

/** The text of one content block, or a line that names what it holds. */
export function blockText(b: AcpContentBlock | undefined | null): string {
  if (!b) return "";
  switch (b.type) {
    case "text": return b.text;
    case "image": return "[image]";
    case "audio": return "[audio]";
    case "resource_link": return b.uri;
    case "resource": return b.resource.text ?? b.resource.uri;
    default: return "";
  }
}

/**
 * What a reader sees as a tool call's output: the text the agent attached,
 * each diff as the file it changed and the new text, and the raw output when
 * there is nothing else.
 */
export function toolOutput(call: AcpToolCall): string | null {
  const parts: string[] = [];
  for (const c of call.content ?? []) {
    if (c.type === "content") parts.push(blockText(c.content));
    else if (c.type === "diff") parts.push(`${c.oldText == null ? "new file" : "edit"} ${c.path}\n${c.newText}`);
  }
  if (!parts.length && call.rawOutput !== undefined && call.rawOutput !== null) {
    parts.push(typeof call.rawOutput === "string" ? call.rawOutput : JSON.stringify(call.rawOutput, null, 2));
  }
  if (!parts.length) return null;
  const text = parts.join("\n");
  return text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + "\n…(truncated)" : text;
}

/** The name a row shows for a tool call: the agent's own, else its kind. */
export function toolName(call: AcpToolCall): string {
  if (call.name) return call.name;
  const kind = call.kind ?? "other";
  return kind === "other" ? "Tool" : kind[0]!.toUpperCase() + kind.slice(1).replace("_", " ");
}

function itemStatus(s: AcpToolStatus | null | undefined, prior: ToolCallItem["status"] | undefined): ToolCallItem["status"] {
  if (s === "completed") return "completed";
  if (s === "failed") return "error";
  if (s === "pending" || s === "in_progress") return "running";
  return prior ?? "running";
}

/**
 * A tool call as a timeline item. An update carries only what changed, so
 * every field it leaves out keeps the value the item already has.
 */
export function toolItem(call: AcpToolCall, prior: ToolCallItem | null, base: Omit<ToolCallItem, "kind" | "toolUseId" | "toolName" | "input" | "summary" | "status" | "output" | "isError" | "parentToolUseId" | "durationMs">): ToolCallItem {
  const status = itemStatus(call.status, prior?.status);
  const done = status === "completed" || status === "error";
  const title = call.title ?? prior?.summary ?? toolName(call);
  return {
    ...base,
    ...(prior ? { id: prior.id, createdAt: prior.createdAt, turnId: prior.turnId } : {}),
    kind: "tool",
    toolUseId: call.toolCallId,
    // An update that names no kind, or only `other`, keeps the name the call
    // had: OpenCode finishes an `execute` call with an update of kind `other`.
    toolName: call.name || (call.kind && call.kind !== "other") ? toolName(call) : prior?.toolName ?? toolName(call),
    input: call.rawInput ?? prior?.input ?? {},
    summary: title,
    status,
    output: toolOutput(call) ?? prior?.output ?? null,
    isError: status === "error",
    parentToolUseId: null,
    durationMs: done ? Date.parse(base.updatedAt) - Date.parse(prior?.createdAt ?? base.createdAt) : null,
  };
}

/** The plan the agent keeps, as the lines of one row. */
export function planText(entries: { content: string; status: string }[]): string {
  return entries.map((e) => `${e.status === "completed" ? "[x]" : e.status === "in_progress" ? "[>]" : "[ ]"} ${e.content}`).join("\n");
}

export function commandInfos(cmds: { name: string; description?: string; input?: { hint?: string } | null }[]): SlashCommandInfo[] {
  const seen = new Set<string>();
  const out: SlashCommandInfo[] = [];
  for (const c of cmds) {
    const name = c.name.replace(/^\//, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: c.description ?? "", argumentHint: c.input?.hint ?? "", source: "sdk" });
  }
  return out;
}

/**
 * The approval a permission request becomes. "Always" is offered only when
 * the agent offers it: the option goes in `suggestions`, which is what a
 * client hands back as `updatedPermissions` when the reader picks it.
 */
export function approvalItem(req: AcpPermissionRequest, requestId: string, base: Pick<ApprovalItem, "id" | "threadId" | "turnId" | "seq" | "createdAt" | "updatedAt">): ApprovalItem {
  const always = req.options.find((o) => o.kind === "allow_always");
  return {
    ...base,
    kind: "approval",
    requestId,
    toolUseId: req.toolCall.toolCallId,
    toolName: toolName(req.toolCall),
    input: req.toolCall.rawInput ?? {},
    summary: req.toolCall.title ?? toolName(req.toolCall),
    suggestions: always ? [{ acpOption: always.optionId, name: always.name }] : [],
    status: "pending",
    decidedAt: null,
  };
}

/**
 * The option a reader's answer picks. A deny picks the agent's "reject once";
 * an allow picks "allow always" when the reader asked for always and the
 * agent offers it, else "allow once". An agent that offers no option of the
 * kind asked for is told the request was cancelled, which every agent reads
 * as a no.
 */
export function permissionOutcome(options: AcpPermissionOption[], answer: Pick<ApprovalAnswer, "behavior" | "updatedPermissions">): AcpPermissionOutcome {
  const pick = (...kinds: AcpPermissionOption["kind"][]) => {
    for (const k of kinds) { const o = options.find((x) => x.kind === k); if (o) return o; }
    return null;
  };
  const always = (answer.updatedPermissions?.length ?? 0) > 0;
  const o = answer.behavior === "deny" ? pick("reject_once", "reject_always") : always ? pick("allow_always", "allow_once") : pick("allow_once", "allow_always");
  return o ? { outcome: "selected", optionId: o.optionId } : { outcome: "cancelled" };
}

/** Kinds of tool call that change the working tree, or run a command that can. */
const CHANGES: ReadonlySet<string> = new Set(["edit", "delete", "move", "execute"]);
const EDITS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

/**
 * Covey's permission mode, held by covey when the agent has no mode of its own
 * that means the same thing: `bypassPermissions` allows every request,
 * `acceptEdits` allows a change to a file, and `plan` refuses every change.
 * `null` asks the reader.
 */
export function autoAnswer(mode: PermissionMode, kind: AcpToolKind | null | undefined): "allow" | "deny" | null {
  if (mode === "bypassPermissions") return "allow";
  if (mode === "acceptEdits" && kind && EDITS.has(kind)) return "allow";
  if (mode === "plan" && kind && CHANGES.has(kind)) return "deny";
  return null;
}

/** The words an agent's own modes use for each of covey's. */
const MODE_WORDS: Record<PermissionMode, RegExp> = {
  default: /^(default|build|code|ask|normal)$/i,
  acceptEdits: /^(accept[-_ ]?edits|auto[-_ ]?edit|auto[-_ ]?accept)$/i,
  plan: /^(plan|architect|read[-_ ]?only)$/i,
  bypassPermissions: /^(bypass[-_ ]?permissions|yolo|auto|full[-_ ]?access|dont[-_ ]?ask)$/i,
};

/** The agent's own mode that means covey's mode, by id or by name, or `null`. */
export function agentModeFor(mode: PermissionMode, modes: AcpModeState | null | undefined): string | null {
  const m = modes?.availableModes.find((x) => MODE_WORDS[mode].test(x.id) || MODE_WORDS[mode].test(x.name));
  return m?.id ?? null;
}

/** Every value a select option offers, groups flattened. */
function optionValues(o: AcpConfigOption): string[] {
  return (o.options ?? []).flatMap((x) => ("group" in x ? x.options.map((y) => y.value) : [x.value]));
}

/** The config option that chooses the model, when the agent has one. */
export function modelOption(options: AcpConfigOption[] | null | undefined): AcpConfigOption | null {
  return options?.find((o) => o.type === "select" && (o.category === "model" || o.id === "model")) ?? null;
}

/**
 * How to put the agent on this model: the config option and the value, or a
 * sentence that says why the agent cannot be. A model the agent does not list
 * is refused here rather than sent, because an agent that takes an unknown
 * value quietly keeps its own.
 */
export function modelChoice(options: AcpConfigOption[] | null | undefined, model: string): { configId: string; value: string } | { refused: string } {
  const o = modelOption(options);
  if (!o) return { refused: "it has no model option" };
  const values = optionValues(o);
  const value = values.find((v) => v === model) ?? values.find((v) => v.endsWith(`/${model}`));
  return value ? { configId: o.id, value } : { refused: `it offers no model named ${model}` };
}

/** The model the agent says it runs now, or `null`. */
export function currentModel(options: AcpConfigOption[] | null | undefined): string | null {
  const v = modelOption(options)?.currentValue;
  return typeof v === "string" ? v : null;
}

/**
 * A message as ACP content. A picture goes as an image block only to an agent
 * that said it reads one; the line that names the file goes either way, so an
 * agent that cannot see the picture can still open the file.
 */
export function promptBlocks(text: string, attachments: Attachment[], cwd: string, images: boolean): AcpContentBlock[] {
  const { blocks, noteLines } = attachmentBlocks(attachments, cwd);
  const out: AcpContentBlock[] = [];
  if (images) {
    for (const b of blocks as { type: string; source?: { media_type: string; data: string } }[]) {
      if (b.type === "image" && b.source) out.push({ type: "image", mimeType: b.source.media_type, data: b.source.data });
    }
  }
  out.push({ type: "text", text: noteLines.length ? `${text}\n\n${noteLines.join("\n")}` : text });
  return out;
}
