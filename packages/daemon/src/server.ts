import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { PROTOCOL_VERSION, isChatProject, chatLevel, type Project, type Command, type RpcRequest, type RpcResponse, type PushMessage, type WireFromDaemon, type PullRequestAttachment, type ClaudeInstall, type ExtensionBundle, type ExtensionOwner, type ThreadExport, type EventsQuery, type AskRelay, type CheckInRelay, type SharedRef, type SharedScope } from "@covey/protocol";
import { SharedFilesError } from "./sharedFiles.js";
import { Engine, EngineError } from "./engine.js";
import { transcribe, TranscribeError } from "./transcribe.js";
import { serveApk } from "./apk.js";
import { isLoopback, isTailnetIp, whois, tailscaleSelf, type TailscaleSelf } from "./tailscale.js";
import { sourceInfo, scheduleRestart, type Updater } from "./update.js";
import { type AppBuilder } from "./appBuild.js";
import { type ClaudeUpdater } from "./claudeUpdate.js";
import { claudeVersions } from "./claudeInfo.js";
import { findClaudes } from "./claudeBinary.js";
import { setupChecklist } from "./setup.js";
import { readPeers, saveMachineSettings, type DaemonConfig } from "./config.js";
import { listRepos, createRepo, cloneUrlsFor, GH_CWD } from "./repos.js";
import { listRemoteBranches } from "./git.js";
import { findWebRoots, serveWeb } from "./web.js";
import { findUpdateDir, serveUpdates } from "./updates.js";
import { serveMedia } from "./media.js";
import { serveThreadFile } from "./threadFiles.js";
import { serveThreadUpload } from "./threadUpload.js";
import { webAddresses } from "./addresses.js";
import { adminRefusal } from "./chat.js";
import { DaemonToken } from "./daemonToken.js";

const STARTED_AT = new Date().toISOString();

/**
 * How often the daemon pings a connection, and so how long a connection that
 * stopped answering is kept.
 *
 * A missed pong terminates it, so the cost of a dead connection is bounded by
 * two of these rather than by TCP. Twenty seconds is long enough that a client
 * busy with a streaming turn is never mistaken for a dead one.
 */
const PING_MS = 20_000;

export interface ServerOptions {
  config: DaemonConfig;
  engine: Engine;
  /** Shared with every listener, so one update streams to all of them. */
  updater: Updater;
  /** The same, for the one app build a machine may be running (#185). */
  builder: AppBuilder;
  /** The same, for the one Claude Code change a machine may be running. */
  claude: ClaudeUpdater;
  host: string;
  log: (msg: string) => void;
  /** How often to ping a connection, in milliseconds. Only a test moves it. */
  pingMs?: number;
  /** This machine's token, shared by every listener so a rotation reaches all of them (#319). With none, a holder of `config.token` that writes nothing. */
  token?: DaemonToken;
}

/**
 * Authentication policy:
 *  1. loopback connections are always accepted (same machine);
 *  2. a matching `?token=` (or Authorization: Bearer) is accepted from anywhere;
 *  3. a tailnet peer is accepted if `tailscale whois` says it belongs to the
 *     same tailnet user as this daemon — zero-config for a personal tailnet.
 */
async function authenticate(req: IncomingMessage, cfg: { token: string }, selfUserId: number | null): Promise<{ ok: true; via: string } | { ok: false; reason: string }> {
  const ip = req.socket.remoteAddress ?? "";
  if (isLoopback(ip)) return { ok: true, via: "loopback" };
  const url = new URL(req.url ?? "/", "http://x");
  const token = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (token && token === cfg.token) return { ok: true, via: "token" };
  if (isTailnetIp(ip)) {
    const peer = await whois(ip);
    if (peer && selfUserId !== null && peer.userId === selfUserId) return { ok: true, via: `tailnet:${peer.loginName}` };
    return { ok: false, reason: peer ? `tailnet user ${peer.loginName} is not the daemon owner` : "unknown tailnet peer" };
  }
  return { ok: false, reason: "no credentials" };
}

export async function startServer(o: ServerOptions): Promise<{ close(): void; port: number }> {
  const token = o.token ?? new DaemonToken(o.config.token, () => { /* a test's listener writes no file */ });
  const keys = { get token() { return token.current; } };
  const self = await tailscaleSelf();
  const selfUserId = self?.userId ?? null;
  // Found once: the package graph does not move while the daemon runs.
  const webRoots = findWebRoots();
  // Where `pnpm run export` in `mobile/` leaves the bundle, or null when nobody
  // has run it here. Found once, but read per request, so a fresh export
  // reaches the next phone that asks without restarting the daemon.
  const updateDir = findUpdateDir();
  const http = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      // pid and startedAt let the CLI replace a daemon that is running older
      // code than the build on disk — otherwise a long-lived daemon silently
      // serves stale behaviour forever, since the CLI reuses any healthy one.
      // `sessions` says how many Claude subprocesses this daemon owns, and the
      // two limits that govern that number. A process list with more `claude`
      // processes than `sessions.live` holds something this daemon did not start.
      res.end(JSON.stringify({ ok: true, machineId: o.config.machineId, name: o.config.name, pid: process.pid, startedAt: STARTED_AT, sessions: o.engine.sessionCensus() }));
      return;
    }
    // A file dropped on a thread of this daemon (#135), so a page anywhere can
    // show it. `authenticate` is the whole gate, as it is for the socket, and
    // the web client's own setting says nothing here: the page is served by one
    // machine of a fleet and a thread runs on any of them, so the daemon that
    // holds the bytes is very often not the daemon that served the page. Gating
    // this on `webEnabled` made every image on a second machine a broken image.
    if (req.url?.startsWith("/file?") || req.url === "/file") {
      void authenticate(req, keys, selfUserId).then((auth) => {
        if (!auth.ok) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end(`file: ${auth.reason}\n`); return; }
        serveThreadFile(req, res, (id) => o.engine.threadFilesRoot(id), (id, path) => o.engine.threadFilePath(id, path));
      }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      return;
    }
    // A file too big to carry inline, on its way *in*: the client streams it
    // here and the `turn.send` behind it names the copy. Gated exactly as
    // `/file` is, and for the same reasons — `authenticate` is the whole gate
    // (a client that may open a shell in that directory may already write
    // every file in it), and the web client's own setting has no say, because
    // the daemon that holds the thread is often not the one serving the page.
    if (req.url === "/upload" || req.url?.startsWith("/upload?")) {
      void authenticate(req, keys, selfUserId).then((auth) => {
        if (!auth.ok) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end(`upload: ${auth.reason}\n`); return; }
        return serveThreadUpload(req, res, { reserve: (id, name) => o.engine.threadUploadPath(id, name), log: o.log });
      }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      return;
    }
    // The Android app itself (#185), for the sideload a native change forces.
    // Gated exactly as `/updates` is, and a browser carries the token on the
    // URL because a download has no header to put it in (#135).
    if (req.url === "/apk" || req.url?.startsWith("/apk?")) {
      void authenticate(req, keys, selfUserId).then((auth) => {
        if (!auth.ok) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end(`apk: ${auth.reason}\n`); return; }
        void serveApk(req, res);
      }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      return;
    }
    // The React Native client's bundle, over the air (#168). Gated by
    // `authenticate` and by nothing else — see `updates.ts` for why the web
    // client's own setting has no say here.
    if (req.url === "/updates" || req.url?.startsWith("/updates/") || req.url?.startsWith("/updates?")) {
      void authenticate(req, keys, selfUserId).then((auth) => {
        if (!auth.ok) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end(`updates: ${auth.reason}\n`); return; }
        serveUpdates(req, res, { dir: updateDir, token: token.current, log: o.log });
      }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      return;
    }
    // The phone's client: static files only, and the WebSocket above stays the
    // one gate. See `web.ts` for what is reachable. Read per request, because
    // the control panel turns it on and off while the daemon runs.
    if (o.engine.machine.settings.webEnabled) {
      if (serveWeb(req, res, webRoots)) return;
      // An attachment from a private repository, by the daemon's token (#110).
      // The one file route that is gated: the answer is a signed link to the
      // bytes, which only the owner may have.
      if (req.url?.startsWith("/media?") || req.url === "/media") {
        void authenticate(req, keys, selfUserId).then((auth) => {
          if (!auth.ok) { res.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); res.end(`media: ${auth.reason}\n`); return; }
          return serveMedia(req, res);
        }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        return;
      }
    }
    else if (req.url === "/") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end(`The web client is off on ${o.config.name}. In the TUI, press enter on this machine and choose "Web server: off" to start it.\n`);
      return;
    }
    res.writeHead(404); res.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  http.on("upgrade", (req, socket, head) => { void upgrade({ req, socket, head, wss, o: { ...o, token }, self, selfUserId }); });

  await new Promise<void>((res, rej) => {
    http.once("error", rej);
    http.listen(o.config.port, o.host, () => res());
  });
  return { close: () => { wss.close(); http.close(); }, port: o.config.port };
}

/** Let a socket in when `authenticate` passes it. A socket the token let in closes when the token is rotated (#319). */
async function upgrade(u: { req: IncomingMessage; socket: Duplex; head: Buffer; wss: WebSocketServer; o: ServerOptions & { token: DaemonToken }; self: TailscaleSelf | null; selfUserId: number | null }): Promise<void> {
  const { req, socket, o } = u;
  const auth = await authenticate(req, { token: o.token.current }, u.selfUserId);
  if (!auth.ok) {
    o.log(`rejected ${req.socket.remoteAddress}: ${auth.reason}`);
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  u.wss.handleUpgrade(req, socket, u.head, (ws) => {
    o.log(`client connected from ${req.socket.remoteAddress} via ${auth.via}`);
    handleConnection(ws, o, u.self, auth.via === "loopback");
    if (auth.via === "token") ws.once("close", o.token.onRotate(() => ws.close(4001, "the token of this machine was rotated")));
  });
}

/**
 * `loopback` says the connection came from this machine. It is the only fact
 * here the daemon works out for itself rather than being told — `clientName`
 * and `callerThread` below are self-declared — so it is the only one a
 * permission may rest on. `secrets.env` does (#126).
 */
/** What a connection needs to hand a client the bytes of a shell or of a `!` command. */
interface TerminalSubs {
  engine: Engine;
  send: (m: WireFromDaemon) => void;
  subs: Map<string, () => void>;
  termSubs: Map<string, string>;
  nextId: () => string;
}

/**
 * Subscribe the connection to one stream of terminal bytes, and answer the
 * subscription's id. One subscription per stream per connection: opening
 * again replaces it, or every byte would arrive twice.
 */
function listenTerminal(c: TerminalSubs, terminalId: string): string {
  const held = c.termSubs.get(terminalId);
  if (held) { c.subs.get(held)?.(); c.subs.delete(held); }
  const id = c.nextId();
  c.subs.set(id, c.engine.onTerminal((tid, ev) => {
    if (tid === terminalId) c.send({ push: "terminal", subscriptionId: id, terminalId, event: ev });
  }));
  c.termSubs.set(terminalId, id);
  return id;
}

/**
 * A `!` command from the composer: start one, or attach to one that runs.
 * The same gate as `terminal.open`, and the same stream: its bytes go out as
 * `terminal` pushes.
 */
function shellRpc(c: TerminalSubs, method: "shell.run" | "shell.attach", p: { threadId?: unknown; command?: unknown; cols?: number; rows?: number; terminalId?: unknown }) {
  if (method === "shell.run") {
    const started = c.engine.shellRun({ threadId: String(p.threadId), command: String(p.command ?? ""), cols: p.cols, rows: p.rows });
    return { ...started, subscriptionId: listenTerminal(c, started.terminalId) };
  }
  const terminalId = String(p.terminalId);
  const attached = c.engine.shellAttach(terminalId);
  return { subscriptionId: listenTerminal(c, terminalId), scrollback: attached.scrollback, cols: attached.cols, rows: attached.rows };
}

function handleConnection(ws: WebSocket, o: ServerOptions, tailnet: TailscaleSelf | null, loopback: boolean) {
  const { engine } = o;
  const send = (m: WireFromDaemon) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
  const subs = new Map<string, () => void>();
  /**
   * The subscription this connection holds on each shell, by terminal id.
   *
   * `terminal.open` both opens and subscribes, and a reader opens the same
   * shell again whenever they come back to it — so without this the second
   * open left the first listener in place and every byte arrived twice.
   */
  const termSubs = new Map<string, string>();
  let subCounter = 0;
  const terms: TerminalSubs = { engine, send, subs, termSubs, nextId: () => `x${++subCounter}` };
  /**
   * The name this connection gave at `hello`. It says whether a person or a
   * program creates the threads that follow, so it is kept for the life of the
   * connection instead of being read once and thrown away. Self-declared: the
   * daemon cannot check it, so nothing that must not be spoofable may rest on
   * it (`ThreadOrigin`).
   */
  let clientName = "";
  /**
   * The thread this connection said it speaks for at `hello` — an agent inside
   * a covey thread, passing on the `COVEY_THREAD_ID` the daemon gave its
   * session. Every thread and every run the connection creates is a child of
   * it, so the sidebar can put the work under the thread that asked for it.
   * Self-declared, exactly like `clientName`, and checked against the db
   * before it is used rather than trusted.
   */
  let callerThread = "";
  /** The admin tier (#247): the daemon's own key, shown at `hello` from this machine — so, unlike `callerThread`, not the client's word. */
  let admin: Project | null = null;
  /** Ends what this connection waits on — a delete the reader has not answered — when it goes. */
  const closed = new AbortController();

  const rpc = async (req: RpcRequest): Promise<RpcResponse> => {
    try {
      const result = isCopyMethod(req.method) ? await copyRpc(engine, req.method, (req.params ?? {}) as Record<string, unknown>, callerThread) : await handle(req);
      return { id: req.id, ok: true, result } as RpcResponse;
    } catch (e: any) {
      const code = e instanceof EngineError ? e.code : "internal";
      return { id: req.id, ok: false, error: { code, message: e?.message ?? String(e) } };
    }
  };

  const handle = async (req: RpcRequest): Promise<unknown> => {
    const p: any = req.params ?? {};
    switch (req.method) {
      case "hello":
        if (p.protocolVersion !== PROTOCOL_VERSION) throw new EngineError("protocol", `daemon speaks v${PROTOCOL_VERSION}, client v${p.protocolVersion}`);
        clientName = typeof p.client === "string" ? p.client : "";
        callerThread = typeof p.threadId === "string" ? p.threadId : "";
        admin = loopback ? engine.adminChat(p.adminKey) : null;
        return engine.machine;
      case "ping":
        // Nothing to report: the answer arriving is the whole of it (#217).
        return null;
      case "shell.snapshot":
        return engine.shellSnapshot();
      case "shell.subscribe": {
        const id = `s${++subCounter}`;
        const after = typeof p.afterSeq === "number" ? p.afterSeq : engine.db.shellSeq();
        const un = engine.onShell((ev) => send({ push: "shell", subscriptionId: id, event: ev }));
        subs.set(id, un);
        // replay then synchronize (after the response so the client has the id)
        queueMicrotask(() => {
          for (const ev of engine.db.shellEventsAfter(after)) send({ push: "shell", subscriptionId: id, event: ev });
          send({ push: "shell.synchronized", subscriptionId: id });
        });
        return { subscriptionId: id };
      }
      case "thread.snapshot":
        return engine.threadSnapshot(p.threadId, p.limit, p.beforeSeq);
      case "thread.subscribe": {
        const id = `t${++subCounter}`;
        const threadId = String(p.threadId);
        const after = typeof p.afterSeq === "number" ? p.afterSeq : engine.db.threadSeq(threadId);
        const un = engine.onThread((tid, ev) => { if (tid === threadId) send({ push: "thread", subscriptionId: id, threadId, event: ev }); });
        subs.set(id, un);
        queueMicrotask(() => {
          const replay = engine.db.threadEventsAfter(threadId, after);
          if (replay === null) {
            // gap too big: resend a snapshot as upserts
            const snap = engine.threadSnapshot(threadId);
            for (const item of snap.items) send({ push: "thread", subscriptionId: id, threadId, event: { seq: item.seq, kind: "item.upserted", item } });
            send({ push: "thread", subscriptionId: id, threadId, event: { seq: snap.seq, kind: "thread.updated", thread: snap.thread } });
          } else {
            for (const ev of replay) send({ push: "thread", subscriptionId: id, threadId, event: ev });
          }
          send({ push: "thread.synchronized", subscriptionId: id, threadId });
        });
        return { subscriptionId: id };
      }
      case "terminal.open": {
        // The socket is the whole gate, as it is for `turn.send`: a client that
        // may tell an agent to run a command may run one itself. Not loopback
        // only, unlike `secrets.env` — the point of this is that the client is
        // usually on another machine from the directory it opens.
        const info = engine.terminalOpen({ threadId: String(p.threadId), cols: p.cols, rows: p.rows });
        const id = listenTerminal(terms, info.terminalId);
        // No replay and no seq: a stream is not a timeline. What a reader who
        // reconnects needs is the screen, and `scrollback` is already in this
        // answer — so there is nothing to synchronize after it.
        return { ...info, subscriptionId: id };
      }
      case "shell.run":
      case "shell.attach":
        return shellRpc(terms, req.method, p);
      case "terminal.input":
        engine.terminalInput(String(p.terminalId), String(p.data ?? ""));
        return null;
      case "terminal.signal":
        engine.terminalSignal(String(p.terminalId), p.signal === "quit" ? "quit" : p.signal === "term" ? "term" : "int");
        return null;
      case "terminal.resize":
        engine.terminalResize(String(p.terminalId), Number(p.cols), Number(p.rows));
        return null;
      case "terminal.close":
        engine.terminalClose(String(p.terminalId));
        return null;
      case "unsubscribe":
        subs.get(p.subscriptionId)?.();
        subs.delete(p.subscriptionId);
        return null;
      case "command": {
        // `system` marks a message covey wrote itself, and the wire is where
        // that claim is refused: a client that set it would be dressing what
        // its reader typed up as news from the daemon.
        if (p.type === "turn.send" && p.system) delete (p as { system?: boolean }).system;
        refuseThreadDelete(p.type, callerThread);
        const seq = await engine.dispatch(p, clientName, callerThread);
        return { commandId: p.commandId, ok: true, seq };
      }
      case "thread.export":
        return engine.exportThread(p.threadId);
      case "thread.import": return importRpc(engine, p);
      case "chat.putFile": return engine.putChatFile(p.threadId, String(p.path ?? ""), String(p.bytes ?? ""));
      case "thread.markMoved":
        engine.handedOver(p.threadId, p.machineId, p.newThreadId);
        return null;
      case "models.list": return engine.models();
      case "shared.folders": case "shared.manifest": case "shared.read": case "shared.write": case "shared.agree": return sharedRpc(engine, req.method, p);
      case "thread.listDir":
        return engine.listThreadDir(p.threadId, String(p.dir ?? ""));
      case "thread.readFile":
        // One file out of a thread's working directory. The socket is
        // the whole gate, as it is for `terminal.open` above: a client that
        // may open a shell in that directory may already read every file in
        // it. That is what lets an agent on one machine of a fleet read the
        // work of a thread on another.
        return engine.readThreadFile(p.threadId, String(p.path ?? ""), p.maxBytes === undefined ? undefined : Number(p.maxBytes));
      case "project.git":
        return engine.projectGit(p.projectId);
      case "chat.open": case "chat.openScoped": case "chat.importScoped": case "chat.moveToken": case "admin.check": case "admin.command": case "admin.ask":
        return chatRpc(engine, req.method, p, { admin, callerThread, signal: closed.signal });
      case "extension.list": case "extension.save": case "extension.approve": case "extension.remove": case "extension.export": case "extension.put": case "extension.setOwner": case "extension.disable": case "extension.enable": case "forge.test": case "events.list": case "rule.test": case "panel.list": case "decision.ask": return extensionRpc(engine, req.method, p, { admin: isWide(admin), callerThread, signal: closed.signal });
      case "secrets.list": return { secrets: engine.secretsList({ threadId: p.threadId, projectId: p.projectId, machine: p.machine === true }) };
      case "transcribe": return transcribeRpc(p);
      case "action.run": return actionRpc(engine, p, callerThread);
      case "secrets.env":
        // The one call that answers with a value, and the one that a token
        // does not open (#126). A secret belongs to the machine that runs the
        // work; `covey env exec` speaks from there, over loopback, and nothing
        // else has a use for it.
        if (!loopback) throw new EngineError("forbidden", "secrets.env answers a connection from this machine only");
        return { env: engine.secretsEnv(p.threadId) };
      case "thread.showFiles":
        // `covey show` (#160). The paths name files on this machine, so only
        // something on this machine can name one — the same rule, and for the
        // same reason, as `secrets.env` above.
        if (!loopback) throw new EngineError("forbidden", "thread.showFiles answers a connection from this machine only");
        return engine.showFiles({
          threadId: String(p.threadId),
          text: p.text === undefined ? undefined : String(p.text),
          files: readAttachmentParams(p.files),
        });
      case "turn.diff": return engine.turnDiff(p.threadId, p.turnId);
      case "usage.report":
        return engine.usageReport({ since: p.since, until: p.until, groupBy: p.groupBy });
      case "machine.source": case "machine.claudeVersions": case "machine.setup":
        return machineRead(req.method);
      case "machine.access":
        // Every connection here passed `authenticate`, so it may hold the
        // token: a tailnet peer is the owner, and the others already have it.
        return { token: o.token!.current, addresses: webAddresses({ port: o.config.port, bind: o.config.bind, tailnetName: tailnet?.dnsName, tailnetIps: tailnet?.ips }), peers: readPeers() };
      case "machine.rotateToken": return rotateToken(o, { loopback, admin: isWide(admin), callerThread, signal: closed.signal });
      case "ask.relay": case "checkIn.relay": return relayRpc(engine, req.method, p, callerThread);
      case "machine.update": return o.updater.start({ restart: p.restart });
      case "machine.buildApp": return o.builder.start();
      case "machine.setClaude":
        return setClaude(engine, p.path);
      case "machine.updateClaude":
        return o.claude.start();
      case "run.issues":
        return engine.runIssues(String(p.projectId), Array.isArray(p.numbers) ? p.numbers.map(Number) : []);
      case "repos.list":
        return listRepos();
      case "repos.branches": {
        // The branches are read the way this machine reaches the repository,
        // the same way it would clone it.
        const url = String(p.url ?? "");
        return listRemoteBranches(url, GH_CWD, await cloneUrlsFor(url));
      }
      case "repos.create":
        return createRepo({ name: String(p.name ?? ""), visibility: p.visibility === "public" ? "public" : "private", description: p.description ? String(p.description) : undefined, ...(p.empty ? { empty: true } : {}) });
      case "run.pullRequest":
        return engine.runPullRequest(String(p.threadId));
      case "thread.openPullRequest":
        return engine.openPullRequest({
          threadId: String(p.threadId),
          title: String(p.title ?? ""),
          body: p.body === undefined ? undefined : String(p.body),
          draft: !!p.draft,
          maxRounds: typeof p.maxRounds === "number" ? p.maxRounds : undefined,
          merge: p.merge === "auto" ? "auto" : p.merge === "manual" ? "manual" : undefined,
          mergeMethod: p.mergeMethod,
          attachments: readAttachmentParams(p.attachments),
          reviews: typeof p.reviews === "number" ? p.reviews : undefined,
        });
      case "thread.commentPullRequest":
        return engine.commentPullRequest({
          threadId: String(p.threadId),
          body: p.body === undefined ? undefined : String(p.body),
          attachments: readAttachmentParams(p.attachments),
        });
      case "thread.requestReview":
        return engine.requestReview({
          threadId: String(p.threadId),
          count: typeof p.count === "number" ? p.count : undefined,
        });
      case "thread.reviewDecide":
        return engine.reviewDecide({
          threadId: String(p.threadId),
          verdict: p.verdict === "approve" ? "approve" : "changes",
          body: p.body === undefined ? undefined : String(p.body),
          attachments: readAttachmentParams(p.attachments),
        });
      case "github.item":
        return engine.githubItem(String(p.projectId), Number(p.number));
      case "github.act":
        return engine.githubAct(String(p.projectId), Number(p.number), p.action, clientName);
      case "run.gate":
        return engine.runGate(String(p.threadId), String(p.label ?? ""), p.state, p.evidence ?? null);
      case "run.memberDiff":
        return engine.runMemberDiff(String(p.threadId));
      case "run.queue":
        return engine.runQueue(Array.isArray(p.entries) ? p.entries : []);
      case "run.merge":
        return engine.runMerge({
          threadId: String(p.threadId),
          label: String(p.label ?? ""),
          state: p.state,
          evidence: p.evidence ?? null,
          actor: p.actor,
          method: p.method,
          queue: p.queue,
        });
      case "run.audit":
        return engine.runAudit(String(p.threadId), String(p.label ?? ""));
      case "machine.restart": {
        const pid = process.pid;
        scheduleRestart(o.log);
        return { pid };
      }
      default:
        throw new EngineError("unknown_method", `unknown method ${(req as any).method}`);
    }
  };

  // Update progress needs no subscription: there is at most one update per
  // machine and it concerns every client connected to it.
  const unUpdate = o.updater.on((update) => send({ push: "machine.update", update }));
  // And the app build, for the same reason: one machine builds one app.
  const unBuild = o.builder.on((run) => send({ push: "machine.appBuild", run }));
  // And a `claude update`, which every session of this machine runs next.
  const unClaude = o.claude.on((run) => send({ push: "machine.claudeInstall", run }));
  const unPanels = tellCurrent(engine, o, send);

  ws.on("message", async (data) => {
    let req: RpcRequest;
    try { req = JSON.parse(data.toString()); } catch { return; }
    send(await rpc(req));
  });
  ws.on("close", () => { closed.abort(); unUpdate(); unBuild(); unClaude(); unPanels(); for (const un of subs.values()) un(); subs.clear(); });
  ws.on("error", () => {});
  // The ping needs a deadline, or it says nothing (#217). A client whose
  // computer went to sleep leaves the connection half open: no FIN arrives, the
  // kernel keeps it in `ESTABLISHED`, and `readyState` reads `OPEN` for as long
  // as anybody cares to look. Without a pong to miss, the daemon only ever
  // learned the truth from TCP running out of retransmissions — so it held the
  // connection, its subscriptions and its thread stream for as long as that
  // took, and serialised every push into it meanwhile.
  //
  // A protocol ping and not a `ping` request, which is the other way round from
  // the client's own heartbeat, because here it is free: a browser and React
  // Native both answer a ping frame in the runtime, with nothing to write and
  // no version to agree on.
  let pong = true;
  ws.on("pong", () => { pong = true; });
  const ping = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    // `terminate` and not `close`: the point of being here is that the other
    // end cannot answer, and a close handshake waits for an answer.
    if (!pong) { ws.terminate(); return; }
    pong = false;
    ws.ping();
  }, o.pingMs ?? PING_MS);
  ws.on("close", () => clearInterval(ping));
}

export type { PushMessage };

/**
 * The daemon writes out speech for its clients (#180): the key that reaches a
 * service is a secret, and a secret belongs to the machine that runs the work
 * rather than to a phone. A machine with no service answers `unavailable`,
 * which tells the client to fall back to whatever it can do itself rather than
 * to say covey is broken.
 */
async function transcribeRpc(p: { audio?: unknown; codec?: unknown; sampleRate?: unknown; samples?: unknown; blockBytes?: unknown }) {
  try {
    return await transcribe({
      audio: String(p.audio),
      codec: p.codec === "pcm16" ? "pcm16" : "ima-adpcm",
      sampleRate: Number(p.sampleRate) || 16000,
      samples: Number(p.samples) || 0,
      blockBytes: p.blockBytes === undefined ? undefined : Number(p.blockBytes),
    });
  } catch (e) {
    if (e instanceof TranscribeError) throw new EngineError(e.code, e.message);
    throw e;
  }
}

/**
 * The covey chat's two calls (#247). Any client may open the chat; what the
 * chat may *do* is the admin tier, which the connection claimed at `hello`
 * with the key only the chat's session holds.
 */
/** What a machine is running and what it has, read now. None of these changes anything. */
async function machineRead(method: "machine.source" | "machine.claudeVersions" | "machine.setup") {
  if (method === "machine.source") return sourceInfo();
  if (method === "machine.claudeVersions") return claudeVersions();
  return { rows: await setupChecklist() };
}

/** `thread.import`: the chat lands in this machine's own chat project (#270), never in a project the export names. */
function importRpc(engine: Engine, p: { export: ThreadExport; projectId?: string; url?: string }) {
  return isChatProject(p.export?.project) ? engine.importChat(p.export) : engine.importThread(p.export, { projectId: p.projectId, url: p.url });
}

async function chatRpc(engine: Engine, method: "chat.open" | "chat.openScoped" | "chat.importScoped" | "chat.moveToken" | "admin.check" | "admin.command" | "admin.ask", p: { token?: unknown; to?: unknown; delete?: unknown; command?: unknown; setup?: unknown; summary?: unknown; grantMove?: unknown; details?: unknown; projectId?: unknown; export?: unknown }, c: { admin: Project | null; callerThread: string; signal: AbortSignal }) {
  if (method === "chat.open") return engine.openChat({ setup: p.setup === true });
  const about = typeof p.projectId === "string" ? p.projectId : undefined;
  if (method === "chat.openScoped") return engine.openScopedChat(about);
  if (method === "chat.importScoped") return engine.importChat(p.export as ThreadExport, about);
  // The token is the whole gate: the background step of a move holds no admin tier (#270).
  if (method === "chat.moveToken") return engine.moveToken({ token: String(p.token ?? ""), to: String(p.to ?? ""), delete: p.delete === true });
  if (!c.admin) throw new EngineError("forbidden", adminRefusal(c.callerThread));
  if (method === "admin.check") return { ok: true, ...engine.adminReach(c.admin) };
  if (method === "admin.ask") {
    const grant = p.grantMove as { to?: unknown } | undefined;
    const token = await engine.adminAsk(c.callerThread, String(p.summary ?? ""), p.command, c.signal, typeof grant?.to === "string" ? { to: grant.to } : undefined, typeof p.details === "string" ? p.details : undefined);
    return { ok: true, ...(token ? { token } : {}) };
  }
  return { seq: await engine.adminCommand(p.command as Command, c.callerThread, c.signal, c.admin) };
}

/** True for the covey chat and a fleet chat: the acts on a whole machine, such as an extension or its token, are not a project chat's. */
function isWide(chat: Project | null): boolean {
  return chat !== null && chatLevel(chat) !== "project";
}

/**
 * What a client that arrives mid-way is told once, now, and what it is told at
 * each change after. A build reports at its steps' boundaries, and gradle is
 * tens of minutes between two of them: a phone whose socket died while the
 * screen was off, which is every phone, would wait for the next step. The same
 * holds for a `claude update`, which downloads about 200 MB, and for the panels
 * (#249): each one's last answer is sent at once, so a client that connects
 * later does not wait for an interval. The engine says the whole list again
 * whenever a panel changes, and a panel that went away is a list without it.
 * Returns what takes the panel subscription away.
 */
function tellCurrent(engine: Engine, o: ServerOptions, send: (m: WireFromDaemon) => void): () => void {
  if (o.builder.current) send({ push: "machine.appBuild", run: o.builder.current });
  if (o.claude.current) send({ push: "machine.claudeInstall", run: o.claude.current });
  // A machine with no panel says nothing on connect, as before: a client that reads the first message as its answer is not surprised.
  const held = engine.panelViews();
  if (held.length > 0) send({ push: "panel.updated", panels: held });
  return engine.onPanels((panels) => send({ push: "panel.updated", panels }));
}

/**
 * The shared folders. The socket is the whole gate, as it is for
 * `thread.readFile`: a client that may open a shell on this machine may
 * already read and write every file in them.
 */
async function sharedRpc(engine: Engine, method: "shared.folders" | "shared.manifest" | "shared.read" | "shared.write" | "shared.agree", p: SharedParams) {
  const ref: SharedRef = { scope: p.scope as SharedScope, ...(p.projectId ? { projectId: String(p.projectId) } : {}) };
  const peer = String(p.peer ?? "");
  try {
    switch (method) {
      case "shared.folders": {
        const t = p.threadId ? engine.db.getThread(String(p.threadId)) : null;
        if (p.threadId && !t) throw new EngineError("not_found", "thread not found");
        return { folders: await engine.shared.list(t?.projectId ?? ref.projectId ?? null) };
      }
      case "shared.manifest": return await engine.shared.manifest(ref, peer);
      case "shared.read": return engine.shared.read(ref, String(p.path ?? ""));
      case "shared.write": {
        if (p.bytes !== null && typeof p.bytes !== "string") throw new EngineError("bad_request", "shared.write takes the bytes as base64, or null to delete the file");
        engine.shared.write(ref, { path: String(p.path ?? ""), bytes: p.bytes, executable: p.executable === true, expect: typeof p.expect === "string" ? p.expect : null });
        return null;
      }
      case "shared.agree": {
        const agreed = Object.entries((p.agreed ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string");
        engine.shared.agree(ref, peer, Object.fromEntries(agreed), String(p.state ?? ""));
        return null;
      }
    }
  } catch (e) {
    if (e instanceof SharedFilesError) throw new EngineError(e.code, e.message);
    throw e;
  }
}

/** What a client sent, before anything checked it. */
interface SharedParams { scope?: unknown; projectId?: unknown; threadId?: unknown; peer?: unknown; path?: unknown; bytes?: unknown; executable?: unknown; expect?: unknown; agreed?: unknown; state?: unknown }

/**
 * The three calls that change an extension (#248). A connection that names a
 * thread is an agent's, and an agent changes an extension through the covey
 * chat alone: the admin tier is the gate, and the reader is asked before an
 * approval or a removal. A client that names no thread is a person's own.
 */
async function extensionRpc(engine: Engine, method: "extension.list" | "extension.save" | "extension.approve" | "extension.remove" | "extension.export" | "extension.put" | "extension.setOwner" | "extension.disable" | "extension.enable" | "forge.test" | "events.list" | "rule.test" | "panel.list" | "decision.ask", p: { name?: unknown; scope?: unknown; rev?: unknown; hash?: unknown; bundle?: unknown; thread?: unknown; kind?: unknown; batch?: unknown; since?: unknown; limit?: unknown }, c: { admin: boolean; callerThread: string; signal: AbortSignal }) {
  // `forge.test` runs the reads of a preset and writes nothing: the socket is its gate.
  // The journal reads and never writes, and the socket is its whole gate, as it
  // is for `forge.test`: a client that may open a shell here may read it.
  if (method === "panel.list") return { panels: engine.panelViews() };
  // The decision model (#313): the daemon holds the key and calls the host.
  // The socket is the gate, as for the journal.
  if (method === "decision.ask") return engine.decisionAsk(c.callerThread, (p as { state?: unknown }).state, (p as { questions?: unknown }).questions);
  if (method === "events.list") return { events: engine.db.listEvents(eventsQuery(p)) };
  // `rule.test` runs nothing and reads the rules of one thread's project: the socket is its gate.
  if (method === "rule.test") return engine.ruleTest(String((p as { threadId?: unknown }).threadId ?? ""), (p as { event: { kind: string; data?: Record<string, unknown> } }).event);
  if (method === "forge.test") return engine.forgeTest(p as unknown as Parameters<Engine["forgeTest"]>[0]);
  const name = String(p.name ?? "");
  if (method === "extension.list") return { extensions: engine.extensions.list() };
  if (method === "extension.export") return engine.extensionExport(name);
  if (c.callerThread && !c.admin) throw new EngineError("forbidden", adminRefusal(c.callerThread));
  if (method === "extension.put") return extensionPut(engine, p);
  if (method === "extension.setOwner") return engine.extensionSetOwner({ name, owner: readOwner((p as { owner?: unknown }).owner) });
  if (method === "extension.disable") return engine.extensionDisable({ name });
  if (method === "extension.enable") return engine.extensionEnable({ name }, c.callerThread, c.signal);
  if (method === "extension.save") {
    if (p.rev !== null && p.rev !== undefined && typeof p.rev !== "number") throw new EngineError("bad_request", "extension.save takes the rev that was read, or null");
    return engine.extensionSave({ name, scope: p.scope, rev: typeof p.rev === "number" ? p.rev : null });
  }
  if (typeof p.rev !== "number") throw new EngineError("bad_request", `${method} needs the rev that was read`);
  if (method === "extension.remove") { await engine.extensionRemove({ name, rev: p.rev }, c.callerThread, c.signal); return { ok: true }; }
  return engine.extensionApprove({ name, hash: String(p.hash ?? ""), rev: p.rev }, c.callerThread, c.signal);
}

/**
 * `extension.put` writes files that a daemon may later run, so it is an
 * admin act from a thread, as a save is. A client that names no thread is
 * the reader's own, or `covey admin --on` with the fleet's token.
 */
function readOwner(v: unknown): ExtensionOwner {
  const o = v as { id?: unknown; name?: unknown } | null;
  if (!o || typeof o.id !== "string" || !o.id || typeof o.name !== "string" || !o.name) throw new EngineError("bad_request", "an owner is a machine: {id, name}");
  return { id: o.id, name: o.name };
}

function extensionPut(engine: Engine, p: { bundle?: unknown; rev?: unknown; owner?: unknown }) {
  if (p.rev !== null && p.rev !== undefined && typeof p.rev !== "number") throw new EngineError("bad_request", "extension.put takes the rev that was read, or null");
  return engine.extensionPut({ bundle: p.bundle as ExtensionBundle, rev: typeof p.rev === "number" ? p.rev : null, ...(p.owner !== undefined ? { owner: readOwner(p.owner) } : {}) });
}

/**
 * The reader's click on an action link (#277). A thread's own connection never
 * clicks for the reader, as it never deletes for them: the agent offers the
 * link, and a person presses it in a client.
 */
function actionRpc(engine: Engine, p: { threadId?: unknown; action?: unknown }, callerThread: string) {
  if (callerThread) throw new EngineError("forbidden", "an action runs when the reader clicks its link in a client; a thread cannot run one");
  return engine.runActionLink(String(p.threadId ?? ""), String(p.action ?? ""));
}

/**
 * Give this machine a new token (#319), and answer it.
 *
 * Three gates. The call answers a connection from this machine only, as
 * `secrets.env` does: a holder of a leaked token must not be able to take the
 * machine from its owner by rotating it. A connection that names a thread is
 * refused, unless it is the covey chat, and the chat asks the reader first,
 * as a delete does: a rotation cuts off every phone and page that holds the
 * old token. A connection that names no thread is the reader's own
 * (`covey token rotate`) and is not asked. The new token goes back to the
 * caller, because `covey token rotate` must put it into the peer list of every
 * other machine; the command never prints it.
 */
async function rotateToken(o: ServerOptions, c: { loopback: boolean; admin: boolean; callerThread: string; signal: AbortSignal }): Promise<{ token: string }> {
  if (!c.loopback) throw new EngineError("forbidden", "machine.rotateToken answers a connection from this machine only");
  if (c.callerThread && !c.admin) throw new EngineError("forbidden", "a thread cannot rotate the token of this machine. The reader runs `covey token rotate` in a terminal, or asks the covey chat");
  const name = o.engine.machine.name;
  if (c.admin) await o.engine.adminAsk(c.callerThread, `Rotate the token of ${name}`, { type: "machine.rotateToken" }, c.signal, undefined, `A phone, a page or a machine that reaches ${name} with the old token cannot connect until it gets the new one. A connection over the tailnet needs no token.`);
  const token = o.token!.rotate();
  o.engine.forgetRedactors();
  o.log(`rotated the token of ${name}`);
  return { token };
}

const COPY_METHODS = ["sync.changes", "sync.items", "sync.transcript", "copy.status", "copy.shell", "copy.thread", "copy.continue", "copy.forget", "copy.settle"] as const;
type CopyMethod = (typeof COPY_METHODS)[number];
const isCopyMethod = (m: string): m is CopyMethod => (COPY_METHODS as readonly string[]).includes(m);

/**
 * The copies of the fleet's conversations. The reads are gated by the socket,
 * as `thread.snapshot` is. A thread's own connection may read and never
 * continue or settle: where a conversation lives is the reader's, or covey's.
 */
function copyRpc(engine: Engine, method: CopyMethod, p: Record<string, unknown>, callerThread: string) {
  const machineId = String(p.machineId ?? "");
  const threadId = String(p.threadId ?? "");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  switch (method) {
    case "sync.changes": return engine.syncChanges(num(p.since), typeof p.store === "string" ? p.store : undefined);
    case "sync.items": case "sync.transcript":
      return engine.syncPart(method === "sync.items" ? "items" : "transcript", { threadId, cursor: num(p.cursor), ...(typeof p.epoch === "string" ? { epoch: p.epoch } : {}) });
    case "copy.status": return engine.copyStatus();
    case "copy.shell": return engine.copyShell(machineId);
    case "copy.thread": return engine.copyThread(machineId, threadId, typeof p.limit === "number" ? p.limit : undefined, typeof p.beforeSeq === "number" ? p.beforeSeq : undefined);
  }
  if (callerThread) throw new EngineError("forbidden", `${method} is the reader's, or a covey daemon's; a thread cannot send it`);
  if (method === "copy.continue") return engine.continueCopy(machineId, threadId);
  if (method === "copy.settle") return engine.copySettle({ threadId, machineId, newThreadId: String(p.newThreadId ?? ""), seq: num(p.seq), running: p.running === true });
  engine.copyForget(machineId);
  return null;
}

/**
 * The two commands a daemon sends a daemon to put a turn in a thread (#306). The relay names no thread at
 * `hello`, and a thread's own connection is refused: the turn it makes is
 * marked as covey's, and an agent must not write one into another thread. It
 * is a gate and not a sandbox, as for `action.run`. `relayIn` writes the text.
 */
function relayRpc(engine: Engine, method: "ask.relay" | "checkIn.relay", p: AskRelay | CheckInRelay, callerThread: string) {
  if (callerThread) throw new EngineError("forbidden", `${method} is sent by a covey daemon to another one; a thread cannot send it`);
  return method === "ask.relay" ? engine.relayIn(p as AskRelay) : engine.checkInRelay(p as CheckInRelay);
}

/**
 * A thread's agent deletes through `covey admin`, which asks the reader first,
 * and from the covey chat alone (#247). No caller of the plain `command` route
 * that names a thread had a use for a delete before the chat existed.
 */
function refuseThreadDelete(type: unknown, callerThread: string): void {
  if (callerThread && (type === "project.delete" || type === "thread.delete")) {
    throw new EngineError("forbidden", `${type} from a thread goes through \`covey admin\` in the covey chat, which asks the reader first`);
  }
}

/** The `attachments` of a pull request call, as `{ name, path }` rows and nothing else. */
function readAttachmentParams(v: unknown): PullRequestAttachment[] {
  if (!Array.isArray(v)) return [];
  return v.map((a) => ({ name: String(a?.name ?? ""), path: String(a?.path ?? "") }));
}

/**
 * `machine.setClaude`. `null` is a real value — the first `claude` covey
 * finds — so an absent key is read as that. A path must be one covey found,
 * so a client cannot point every session at a file of its choice.
 */
async function setClaude(engine: Engine, raw: unknown): Promise<ClaudeInstall> {
  const path = typeof raw === "string" && raw ? raw : null;
  if (path && !findClaudes().includes(path)) throw new EngineError("bad_path", `${path} is not a \`claude\` covey found on this machine`);
  engine.machine.settings = { ...saveMachineSettings({ claudePath: path }), bind: engine.machine.settings.bind };
  return (await engine.refreshClaude()) ?? claudeVersions();
}

/** A journal query from the wire: each field is kept only if it has the right type. */
function eventsQuery(p: { thread?: unknown; kind?: unknown; batch?: unknown; since?: unknown; limit?: unknown }): EventsQuery {
  return {
    ...(typeof p.thread === "string" ? { thread: p.thread } : {}), ...(typeof p.kind === "string" ? { kind: p.kind } : {}),
    ...(typeof p.batch === "string" ? { batch: p.batch } : {}), ...(typeof p.since === "string" ? { since: p.since } : {}),
    ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
  };
}
