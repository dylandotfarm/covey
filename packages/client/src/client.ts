import {
  PROTOCOL_VERSION, USER_CLIENT, isPush, type RpcMethods, type RpcMethodName, type WireFromDaemon, type PushMessage,
  type MachineInfo, type ShellSnapshot, type ShellEvent, type ThreadEvent, type SavedMachine, type CommandEnvelope, type Command,
  type TerminalEvent, type TerminalId,
  type AppBuildRun,
  type ClaudeInstallRun, type PanelView, type MachineUpdate,
} from "@covey/protocol";
import { uuid } from "./uuid.js";

/**
 * What the client needs from a socket, and no more. The browser's `WebSocket`
 * and the `ws` package both satisfy it, so one client runs in the TUI and on
 * a phone. Events are read through `addEventListener`, which is the one
 * surface the two share; `on` is node only.
 */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (ev: { message?: string }) => void): void;
}

/** Open a socket to `url`. The default is the runtime's own `WebSocket`. */
export type Dial = (url: string) => SocketLike;

/** `readyState` of a socket that is open. The same number on every runtime. */
const OPEN = 1;

/**
 * What the socket is doing, as the sidebar reads it.
 *
 * `offline` is the one that is not about the socket: it means the client has
 * stopped dialling. The other four all say "a connection is on its way, or was
 * a moment ago", which is why a machine that had been off since breakfast read
 * the same as one about to answer (issue #68).
 */
export type ConnState = "connecting" | "connected" | "disconnected" | "error" | "offline";

export interface ClientEvents {
  state(state: ConnState, error?: string): void;
  shellSnapshot(snap: ShellSnapshot): void;
  shellEvent(ev: ShellEvent): void;
  shellSynchronized(): void;
  threadEvent(threadId: string, ev: ThreadEvent): void;
  threadSynchronized(threadId: string): void;
  machineUpdate(update: MachineUpdate): void;
  /**
   * Bytes and verdicts from a shell the caller opened (#10). Not held here the
   * way a thread subscription is: a shell belongs to the panel that opened it,
   * so the caller keeps the id, and a reconnect re-opens rather than replays —
   * `terminal.open` answers with the scrollback, which is the whole of what a
   * stream can give back.
   *
   * Optional, because a client that never calls `terminal.open` can never be
   * sent one: the page and the phone have no shell panel, and a stub each
   * would say they might.
   */
  terminalEvent?(terminalId: TerminalId, ev: TerminalEvent): void;
  /**
   * Progress of an Android app build on that machine (#185).
   *
   * Optional for a different reason from the one above: this push is a
   * broadcast and arrives whether a client asked or not, so a client with
   * nowhere to paint it simply has no member. The app is the only client with
   * the row — it is the only one that can install what comes out.
   */
  machineAppBuild?(run: AppBuildRun): void;
  /**
   * Progress of a Claude Code change on that machine.
   *
   * Optional for `machineAppBuild`'s reason: a broadcast arrives whether a
   * client asked or not, and one with nowhere to paint it has no member. It
   * ends in a restart, so the last thing a client hears on this socket is
   * often the run that says `succeeded`.
   */
  machineClaudeInstall?(run: ClaudeInstallRun): void;
  /** Every panel this machine holds, whole (#249). Sent on connect and at each change. */
  machinePanels?(panels: PanelView[]): void;
}

const BACKOFF = [500, 1000, 2000, 4000, 8000];

/**
 * How often the client asks a quiet socket whether it is still there (#217).
 *
 * A computer that sleeps leaves the socket half open, and nothing in the
 * runtime will say so: `readyState` reads `OPEN`, every call is serialised
 * into a connection that will never deliver it, and the only thing that ever
 * discovers the truth is TCP running out of retransmissions minutes later.
 * The reader meets that as a machine the sidebar calls connected and which
 * takes no message.
 *
 * Ten seconds, so the worst case — a socket that dies the moment after a
 * message arrives — is noticed in twenty. One small frame per machine per ten
 * seconds is the whole cost, and only on a connection with no traffic of its
 * own, which is what `beat` reads `lastHeard` for.
 */
const HEARTBEAT_MS = 10_000;

/** Why `dropSocket` dropped a socket the heartbeat got no answer from. */
const NO_ANSWER = "the machine stopped answering";

/**
 * Let the process end with `timer` still pending.
 *
 * This package compiles against `DOM` alone — nothing in `client` or
 * `protocol` may import a node module, or the web client stops loading — so
 * the type of a timer here is `number`, which has no `unref`. Node's timer
 * does, and this cast is how one line reaches it without taking node's types
 * on. Without it a client nobody stopped holds the test runner open, which is
 * the defect behind issue #53.
 */
function unref(timer: unknown) {
  (timer as { unref?: () => void } | null)?.unref?.();
}

/**
 * How many dials a machine gets before the client calls it offline and stops.
 *
 * Three numbers because the three cases are not the same problem:
 *
 * - `first` — the machine has never answered. The likely cause is a typo in
 *   the URL or a port nothing listens on, and the reader wants to hear that
 *   now, not in an hour.
 * - `again` — it answered before, so the address is right and something else
 *   went away: a laptop lid, a tailnet hiccup, a daemon that crashed. That
 *   earns more patience. Twelve dials walk the whole backoff and add up to
 *   about a minute, or several against a host that times its handshake out
 *   rather than refusing it.
 *
 *   The lid is the case the number is chosen for, and six dials were not
 *   enough for one (#217). A computer that wakes has a network stack still
 *   coming up and a tailnet still re-establishing, which takes longer than
 *   the thirty seconds six dials bought; all six then failed against a
 *   machine that was about to answer, and `giveUp` put the row away for good.
 *   A dial is a socket and nothing more, so the extra ones are cheap.
 * - `restarting` — we asked the daemon to restart, so the drop is the request
 *   working. The reconnect is the only way `machine.update` can report success,
 *   so a cap that bit here would turn every update into a failure. Forty dials
 *   at the 8 s ceiling is about five minutes, which covers a pull, a rebuild
 *   and a restart on the slowest machine in the fleet, and still ends.
 */
export const TRIES = { first: 3, again: 12, restarting: 40 } as const;

export interface ClientOptions {
  /** Delays between dials, in milliseconds. Only a test moves it. */
  backoff?: readonly number[];
  /**
   * How to open a socket. The TUI passes the `ws` package, for its handshake
   * timeout; a browser and a test leave it out and get the global `WebSocket`.
   */
  dial?: Dial;
  /** The name given at `hello`. `USER_CLIENT` unless the caller is another client. */
  clientName?: string;
  /** How often to probe a quiet socket, in milliseconds. Only a test moves it. */
  heartbeatMs?: number;
}

/**
 * One connection to one daemon. Owns reconnect (single retry owner), the
 * shell subscription with seq-based replay, and at most one thread
 * subscription at a time (the thread currently on screen).
 */
export class MachineClient {
  info: MachineInfo | null = null;
  state: ConnState = "connecting";
  private ws: SocketLike | null = null;
  private nextId = 1;
  private waits = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private attempt = 0;
  private closed = false;
  /** This machine has answered at least once, so its address is not the problem. */
  private everConnected = false;
  /** We asked the daemon to restart, so the drop that follows is expected. */
  private expectingRestart = false;
  /** Why the last dial failed, kept so the offline row can say more than "offline". */
  private lastError: string | null = null;
  private shellSeq = -1;
  private shellSubId: string | null = null;
  /**
   * The thread this client streams, and what it holds for it on *this* socket.
   *
   * `subId` is null until the subscription is open and again the moment the
   * socket drops (`onClose`), so it reads as "open on the connection we have
   * now". `opening` covers the gap while the call is in flight — see
   * `openThreadSub`, which is the one place either is set.
   */
  private threadSub: { threadId: string; subId: string | null; opening: boolean; seq: number } | null = null;
  /** Bumped per watchThread, so a slow snapshot cannot take back the stream. */
  private watchGen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The heartbeat (#217), and the two facts it decides on.
   *
   * `lastHeard` is when the daemon last said anything at all — an answer, an
   * error, a push — so a connection with traffic of its own is never probed.
   * `probePending` says a probe went out and nothing has arrived since, which
   * is the one state that means the socket is gone.
   */
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  private probePending = false;
  private readonly backoff: readonly number[];
  private readonly dial: Dial;
  private readonly clientName: string;
  private readonly heartbeatMs: number;

  constructor(readonly saved: SavedMachine, private ev: ClientEvents, opts: ClientOptions = {}) {
    this.backoff = opts.backoff ?? BACKOFF;
    this.dial = opts.dial ?? ((url) => new WebSocket(url));
    this.clientName = opts.clientName ?? USER_CLIENT;
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  }

  get key() { return this.saved.url; }

  /** Dials since the last connection. A test counts them; nothing else reads it. */
  get attempts() { return this.attempt; }

  start() { this.connect(); }

  /**
   * Dial again now, and give the machine a fresh budget of attempts.
   *
   * This is what the reader presses on an offline row. It is also safe to call
   * at any other time: a dial already in flight is left alone, because starting
   * a second one would orphan the first, whose own `close` would then schedule
   * a third.
   */
  retry() {
    this.attempt = 0;
    this.lastError = null;
    if (this.closed || this.state === "connecting" || this.state === "connected") return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.connect();
  }

  /**
   * The daemon is about to go away because we asked it to. Until it answers
   * again, the drop is the request working, so the cap becomes the long one —
   * see `TRIES.restarting`.
   */
  expectRestart() {
    this.expectingRestart = true;
    this.attempt = 0;
    // A restart asked for after the client already gave up has to start dialling
    // again; nothing else will.
    if (this.state === "offline") this.retry();
  }

  stop() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.stopBeat();
    this.ws?.close();
  }

  private connect() {
    if (this.closed) return;
    // Counted here rather than where the retry is scheduled, so the number is
    // "dials made" and the cap reads as the number of dials it is.
    this.attempt++;
    const url = new URL(this.saved.url);
    if (this.saved.token) url.searchParams.set("token", this.saved.token);
    this.setState("connecting");
    const ws = this.dial(url.toString());
    this.ws = ws;
    ws.addEventListener("open", async () => {
      try {
        this.info = await this.rpc("hello", { protocolVersion: PROTOCOL_VERSION, client: this.clientName });
        // The budget resets here, not when the socket opens: a socket that
        // opens is not a machine that answered. A daemon a protocol version
        // behind opens every socket and refuses every hello, and a budget that
        // reset on `open` would never run out on it.
        this.attempt = 0;
        this.everConnected = true;
        this.expectingRestart = false;
        this.lastError = null;
        this.setState("connected");
        this.startBeat();
        await this.resubscribe();
      } catch (e: any) {
        // When the socket went first, `onClose` has already said what happens
        // next. Do not paint "error" over the "offline" it settled on, because
        // then the row would claim a dial that nobody is making.
        if (this.state === "offline") return;
        this.setState("error", e.message);
        ws.close();
      }
    });
    ws.addEventListener("message", (m) => this.onMessage(JSON.parse(String(m.data))));
    ws.addEventListener("close", () => { if (ws === this.ws) this.onClose(); });
    // A browser's error event says nothing. The `ws` package names the status
    // the daemon refused with, and 401 is the one a reader can act on.
    //
    // Guarded like `close`, and for a reason the heartbeat made real: a socket
    // `dropSocket` gave up on is left for the runtime to tidy away, and the
    // runtime tidies it away by failing it — minutes later, when TCP runs out
    // of retransmissions. Ungated, that late error painted "error" over a
    // connection that had been working again since.
    ws.addEventListener("error", (e) => {
      if (ws !== this.ws) return;
      this.setState("error", refusal(e.message ?? "socket error"));
    });
  }

  private onClose() {
    this.stopBeat();
    for (const w of this.waits.values()) { clearTimeout(w.timer); w.rej(new Error("disconnected")); }
    this.waits.clear();
    this.shellSubId = null;
    // The subscription belonged to the socket that has just gone, so a
    // reconnect opens a new one. `opening` goes with it: the call in flight has
    // just been rejected with "disconnected" along with every other wait.
    if (this.threadSub) { this.threadSub.subId = null; this.threadSub.opening = false; }
    if (this.closed) { if (this.state !== "error") this.setState("disconnected"); return; }
    // The budget depends on what kind of silence this is. A daemon we asked to
    // restart gets the long one; a machine that has answered before gets more
    // than one that never has.
    const budget = this.expectingRestart ? TRIES.restarting : this.everConnected ? TRIES.again : TRIES.first;
    // "offline" replaces "disconnected" rather than following it: one drop is
    // one thing to say, and saying both would paint the row twice.
    if (this.attempt >= budget) { this.giveUp(budget); return; }
    if (this.state !== "error") this.setState("disconnected");
    // `attempt - 1` because the dial has already been counted. It is 0 only
    // just after a connection that worked, and there the wait is the first
    // delay rather than none: `backoff[-1]` is `undefined`, which `setTimeout`
    // reads as "now".
    const delay = this.backoff[Math.min(Math.max(this.attempt - 1, 0), this.backoff.length - 1)]!;
    this.timer = setTimeout(() => this.connect(), delay);
  }

  /**
   * Stop dialling and say so.
   *
   * The reason carries the last error rather than flattening it: a host that is
   * off and a token the daemon refuses both end here, and they are not the same
   * problem. Nothing restarts this but `retry` or `expectRestart` — see the
   * pull request for issue #68 for why there is no heartbeat.
   */
  private giveUp(budget: number) {
    const why = this.lastError && !isSilence(this.lastError) ? this.lastError : `no answer after ${budget} tries`;
    this.setState("offline", why);
  }

  private setState(s: ConnState, err?: string) {
    this.state = s;
    if (err) this.lastError = err;
    this.ev.state(s, err);
  }

  /**
   * Start asking a connected socket whether it is still there (#217).
   *
   * This is not the heartbeat issue #68 declined, and the difference is the
   * whole of why it may exist. That one was a background probe against a
   * machine the client had *given up* on, which would have contradicted the
   * honest "we have stopped trying" the offline row promises. This one runs
   * only while the client calls itself connected, and it contradicts nothing:
   * it turns a socket that has silently died into the `close` the reconnect
   * already knows what to do with. Nothing here ever restarts a dial that
   * `giveUp` ended.
   */
  private startBeat() {
    if (this.beatTimer) return;
    this.lastHeard = Date.now();
    this.probePending = false;
    this.beatTimer = setInterval(() => this.beat(), this.heartbeatMs);
    unref(this.beatTimer);
  }

  private stopBeat() {
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.beatTimer = null;
    this.probePending = false;
  }

  /**
   * One beat: ask, or conclude.
   *
   * The conclusion is drawn from `lastHeard` and never from what the probe's
   * own promise did. A rejection is not death — a daemon too old to know the
   * method rejects with `unknown_method`, and a reply of any kind means the
   * bytes went there and came back. Only silence across two beats is death,
   * which is why the answer is read on the beat after the asking rather than
   * awaited here.
   */
  private beat() {
    if (Date.now() - this.lastHeard < this.heartbeatMs) { this.probePending = false; return; }
    if (this.probePending) { this.dropSocket(NO_ANSWER); return; }
    this.probePending = true;
    // The timeout matches the period so the wait is cleaned up by the time the
    // next beat reads it. The result is thrown away on purpose: `onMessage` has
    // already recorded the only part of it that matters.
    void this.rpc("ping", {}, this.heartbeatMs).catch(() => {});
  }

  /**
   * Treat the socket as gone, now, on the client's own say-so.
   *
   * A half-open socket cannot be closed in any way that is quick: `close()`
   * starts a handshake the other end will never finish, and the runtime waits
   * that out before it says the word. So the client stops waiting for
   * permission — it drops its reference first, which is what makes every
   * listener on the dead socket a no-op (both compare against `this.ws`), and
   * then takes the ordinary reconnect path. `onClose` rejects the calls that
   * were waiting on it, so a message the reader sent into the dead socket
   * fails here rather than at the end of its own minute.
   *
   * `close()` is still called, because the runtime should release what it holds
   * whenever it manages to.
   */
  private dropSocket(why: string) {
    const dead = this.ws;
    this.ws = null;
    this.lastError = why;
    try { dead?.close(); } catch { /* a socket already past closing */ }
    this.onClose();
  }

  private async resubscribe() {
    if (this.shellSeq < 0) {
      const snap = await this.rpc("shell.snapshot", {});
      this.shellSeq = snap.seq;
      this.ev.shellSnapshot(snap);
    }
    const { subscriptionId } = await this.rpc("shell.subscribe", { afterSeq: this.shellSeq });
    this.shellSubId = subscriptionId;
    if (this.threadSub) await this.openThreadSub(this.threadSub.threadId, this.threadSub.seq);
  }

  /**
   * Open the thread subscription, **once per socket**.
   *
   * Two callers want it at the same moment, and that is not a rare case but the
   * ordinary one for a client that opens a conversation as its machine answers:
   * `setState("connected")` is raised *before* `resubscribe` is awaited, so a
   * caller watching a thread from the state callback has `watchThread` in
   * flight when `resubscribe` reaches its own `if (this.threadSub)`. Both then
   * asked, and the second answer overwrote `subId` — which left the first
   * subscription open for the life of the socket, because `unwatchThread` only
   * knows the last id. The daemon pushed every item of that conversation twice,
   * and `item.upserted` is exempt from the seq filter in `onPush`, so both
   * copies arrived: two pushes and two paints per item of a streaming reply, on
   * a phone with one thread for the paint and the keyboard.
   *
   * Nothing above has to know the order it happened in. A subscription this
   * socket already holds, or is in the middle of asking for, is not asked for
   * again.
   */
  private async openThreadSub(threadId: string, afterSeq: number) {
    const sub = this.threadSub;
    if (!sub || sub.threadId !== threadId || sub.subId !== null || sub.opening) return;
    sub.opening = true;
    try {
      const { subscriptionId } = await this.rpc("thread.subscribe", { threadId, afterSeq });
      // A later watch may own the stream by now. Give the subscription back
      // rather than stealing it from under them.
      if (this.threadSub?.threadId === threadId) this.threadSub.subId = subscriptionId;
      else await this.rpc("unsubscribe", { subscriptionId }).catch(() => {});
    } finally {
      if (this.threadSub === sub) sub.opening = false;
    }
  }

  /**
   * Watch a thread: returns the snapshot, then streams events via ev.threadEvent.
   *
   * Only the snapshot is on the critical path. Dropping the previous
   * subscription and opening the new one are the daemon's business, so they run
   * behind the first paint rather than costing two more round trips before it —
   * which is what browsing the sidebar over a tailnet was paying per row. The
   * new subscription carries `afterSeq = snap.seq`, so nothing that happens
   * while it is opening is lost; it is replayed.
   */
  async watchThread(threadId: string, limit = 300) {
    const gen = ++this.watchGen;
    void this.unwatchThread();
    const snap = await this.rpc("thread.snapshot", { threadId, limit });
    // Snapshots raced: a later watch already owns the subscription. Hand the
    // snapshot back anyway — the store decides whether it is still wanted — but
    // do not steal the stream from under it.
    if (gen !== this.watchGen) return snap;
    this.threadSub = { threadId, subId: null, opening: false, seq: snap.seq };
    if (this.state === "connected") void this.openThreadSub(threadId, snap.seq).catch(() => {});
    return snap;
  }

  /**
   * Watch a thread the caller already holds items for, from the seq it holds
   * them at. No snapshot: `thread.subscribe` replays the events after that seq,
   * and the daemon resends a snapshot as upserts when the gap is too large to
   * replay. So a revisit costs nothing on the path to the first paint — which
   * over a tailnet is the whole cost, because there the round trip is the bill.
   */
  resumeThread(threadId: string, afterSeq: number) {
    this.watchGen++; // a snapshot still in flight must not take the stream back
    void this.unwatchThread();
    this.threadSub = { threadId, subId: null, opening: false, seq: afterSeq };
    if (this.state === "connected") void this.openThreadSub(threadId, afterSeq).catch(() => {});
  }

  async unwatchThread() {
    const sub = this.threadSub;
    this.threadSub = null;
    if (sub?.subId && this.state === "connected") await this.rpc("unsubscribe", { subscriptionId: sub.subId }).catch(() => {});
  }

  private onMessage(m: WireFromDaemon) {
    // Anything at all from the daemon is proof the socket carries bytes, so it
    // answers the heartbeat's question whatever it says. An error counts, which
    // is what lets a daemon too old to know `ping` refuse it and still read as
    // alive (#217).
    this.lastHeard = Date.now();
    this.probePending = false;
    if (isPush(m)) return this.onPush(m);
    const w = this.waits.get(m.id);
    if (!w) return;
    this.waits.delete(m.id);
    // The deadline has been met, so it stops being one. Left running, every
    // call held a timer for a minute after it was answered — which is a minute
    // of process the event loop cannot end.
    clearTimeout(w.timer);
    if (m.ok) w.res(m.result); else w.rej(Object.assign(new Error(m.error.message), { code: m.error.code }));
  }

  private onPush(m: PushMessage) {
    switch (m.push) {
      case "shell":
        if (m.event.seq <= this.shellSeq) return; // replay overlap
        this.shellSeq = m.event.seq;
        this.ev.shellEvent(m.event);
        return;
      case "shell.synchronized":
        this.ev.shellSynchronized();
        return;
      case "thread":
        if (!this.threadSub || this.threadSub.threadId !== m.threadId) return;
        if (m.event.seq <= this.threadSub.seq && m.event.kind !== "item.upserted") return;
        this.threadSub.seq = Math.max(this.threadSub.seq, m.event.seq);
        this.ev.threadEvent(m.threadId, m.event);
        return;
      case "thread.synchronized":
        this.ev.threadSynchronized(m.threadId);
        return;
      case "terminal":
        this.ev.terminalEvent?.(m.terminalId, m.event);
        return;
      case "machine.update":
        this.ev.machineUpdate(m.update);
        return;
      case "machine.appBuild":
        this.ev.machineAppBuild?.(m.run);
        return;
      case "machine.claudeInstall":
        this.ev.machineClaudeInstall?.(m.run);
        return;
      case "panel.updated":
        this.ev.machinePanels?.(m.panels);
        return;
    }
  }

  /**
   * One request. `timeoutMs` is how long to wait for the answer: a minute for
   * everything, except a call the daemon itself gives ten minutes, such as a
   * clone. The caller that knows the daemon's budget says so.
   */
  rpc<M extends RpcMethodName>(method: M, params: RpcMethods[M]["params"], timeoutMs = 60_000): Promise<RpcMethods[M]["result"]> {
    return new Promise((res, rej) => {
      if (!this.ws || this.ws.readyState !== OPEN) return rej(new Error("not connected"));
      const id = this.nextId++;
      const timer = setTimeout(() => { if (this.waits.delete(id)) rej(new Error(`${method} timed out`)); }, timeoutMs);
      this.waits.set(id, { res, rej, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  command(cmd: Command, timeoutMs?: number) {
    const env: CommandEnvelope = { ...cmd, commandId: uuid() } as CommandEnvelope;
    return this.rpc("command", env, timeoutMs);
  }

  /**
   * Ask the daemon to write out what somebody said (#180).
   *
   * The timeout is the caller's longest wait, and it is generous on purpose:
   * the service is usually under a second, but a phone on a mobile link has to
   * carry the recording there first. A daemon with nothing set up answers the
   * code `unavailable`, which a caller should read as "do it yourself" rather
   * than as a failure to show anybody.
   */
  transcribe(params: RpcMethods["transcribe"]["params"], timeoutMs = 30000) {
    return this.rpc("transcribe", params, timeoutMs);
  }

  /**
   * Run the action of a link the reader clicked (#277). Ask the reader first:
   * this runs a command on the daemon's machine. The wait is the longest an
   * action may run (ten minutes) and a little more.
   */
  runAction(threadId: string, action: string, timeoutMs = 11 * 60_000) {
    return this.rpc("action.run", { threadId, action }, timeoutMs);
  }
}

/** The words for a handshake the daemon refused, where the socket says the status. */
function refusal(message: string): string {
  const m = /Unexpected server response: (\d+)/.exec(message);
  if (!m) return message;
  return m[1] === "401" ? "unauthorized (not a tailnet peer of the owner, or bad token)" : `http ${m[1]}`;
}

/**
 * True when the error only means "nobody answered" — which the attempt count
 * already says, and better. Anything else is a machine that is there and said
 * no, and the reader needs the words.
 */
function isSilence(message: string): boolean {
  // A bare "disconnected" is the socket going away before `hello` was answered,
  // which is silence with extra steps and says less than the count does. The
  // heartbeat's own reason is the same kind of thing: it says what covey noticed
  // first, not why the dials that followed failed.
  if (message === "disconnected" || message === NO_ANSWER) return true;
  return /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|handshake has timed out|socket hang up/i.test(message);
}
