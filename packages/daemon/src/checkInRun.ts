/**
 * The watch tick of the check-ins: which members are due, who hears of them,
 * and one turn for all of them (`checkIn.ts` holds the rules and the words).
 *
 * The daemon that holds the members decides and keeps the record on each row,
 * so a restart loses nothing. A supervisor on another machine gets the reports
 * through `checkIn.relay`, and its own daemon writes the turn.
 */
import type { AskRelayAnswer, CheckInRelay, MemberReport, Thread, ThreadCheckIn, TimelineItem } from "@covey/protocol";
import { threadIsBusy, threadOnLimit } from "@covey/protocol";
import { asksReader, checkInDue, checkInTurn, isNews, memberKey, memberNow, memberReport, newCheckIn, readReports, type MemberNow } from "./checkIn.js";
import type { Supervisor } from "./routeAsk.js";

/** How long a machine that did not take a check-in is left alone before the next try. */
export const RELAY_RETRY_MS = 2 * 60_000;

/** The same for a machine whose covey is too old to take one: only an update there changes the answer. */
export const RELAY_OLD_MS = 6 * 3_600_000;

/** How many of a member's latest items a report reads. */
const ITEMS_READ = 200;

export interface CheckInHost {
  now(): number;
  threads(): Thread[];
  thread(id: string): Thread | null;
  items(id: string, limit: number): TimelineItem[];
  supervisor(t: Thread): Supervisor | null;
  /** True when a rule's command holds the thread. */
  held(id: string): boolean;
  isChat(t: Thread): boolean;
  redact(threadId: string, r: MemberReport): MemberReport;
  save(t: Thread): void;
  relay(member: Thread, machineId: string, p: Omit<CheckInRelay, "from">): Promise<AskRelayAnswer>;
  /** Write the event down and send the turn. A failure is a note in the supervisor's thread, and never a throw. */
  send(to: string, text: string, data: { members: string[]; news: boolean; machine: string | null }): Promise<void>;
  log(m: string): void;
}

interface Member { t: Thread; now: MemberNow; rec: ThreadCheckIn; due: boolean }
interface Group { sup: Supervisor; members: Member[] }

export class CheckIns {
  private running = false;
  /** When a machine may be tried again, by supervisor. */
  private retryAt = new Map<string, number>();

  constructor(private host: CheckInHost) {}

  /** One tick. Returns the supervisors that heard something. */
  async fire(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const told: string[] = [];
      // One at a time, as the timers go: each turn may start a session.
      for (const g of this.groups()) if (await this.tell(g)) told.push(g.sup.to);
      return told;
    } finally {
      this.running = false;
    }
  }

  private groups(): Group[] {
    const groups = new Map<string, Group>();
    const nowMs = this.host.now();
    for (const t of this.host.threads()) {
      if (t.archivedAt && !t.checkIn) continue;
      const sup = this.host.supervisor(t);
      const now = sup && memberNow(t, nowMs);
      if (!sup || !now) continue;
      if (!t.checkIn) { this.begin(t, now); continue; }
      const due = checkInDue(t, now, t.checkIn, nowMs);
      if (!due) continue;
      const key = supKey(sup);
      const g = groups.get(key) ?? { sup, members: [] };
      g.members.push({ t, now, rec: t.checkIn, due: due === "due" });
      groups.set(key, g);
    }
    return [...groups.values()].filter((g) => g.members.some((m) => m.due));
  }

  /**
   * The first sight of a member from before check-ins existed. What it did
   * until now is history and no news, or an update of covey would send every
   * supervisor a turn about threads that ended last month.
   */
  private begin(t: Thread, now: MemberNow): void {
    this.save(t.id, { ...newCheckIn(this.host.now()), key: now.state === "working" ? "" : memberKey(t, now) });
  }

  private save(id: string, rec: ThreadCheckIn): void {
    const fresh = this.host.thread(id);
    if (fresh) this.host.save({ ...fresh, checkIn: rec });
  }

  private async tell(g: Group): Promise<boolean> {
    const nowMs = this.host.now();
    const news = g.members.some((m) => isNews(m.t, m.now));
    const reports = () => g.members.map((m) => this.host.redact(m.t.id, memberReport(m.t, m.now, m.rec, this.host.items(m.t.id, ITEMS_READ), nowMs)));
    if (g.sup.machineId) return this.tellRemote(g, g.sup.machineId, news, reports);
    const sup = this.host.thread(g.sup.to);
    if (!sup || !this.ready(sup, news)) return false;
    // Built before the record moves, because the record says what is new.
    const text = checkInTurn(reports(), { chat: this.host.isChat(sup), news });
    this.heard(g, nowMs);
    await this.host.send(sup.id, text, { members: g.members.map((m) => m.t.id), news, machine: null });
    return true;
  }

  private async tellRemote(g: Group, machineId: string, news: boolean, reports: () => MemberReport[]): Promise<boolean> {
    const key = supKey(g.sup);
    const nowMs = this.host.now();
    if ((this.retryAt.get(key) ?? 0) > nowMs) return false;
    try {
      const answer = await this.host.relay(g.members[0]!.t, machineId, { to: g.sup.to, news, reports: reports() });
      if ("delivered" in answer) { this.retryAt.delete(key); this.heard(g, nowMs); return true; }
      // A supervisor that is gone hears nothing, so its members owe it nothing more.
      if ("gone" in answer) this.heard(g, nowMs);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.host.log(`check-in not delivered to=${g.sup.machineName ?? machineId}: ${why}`);
      if (/unknown method/i.test(why)) { this.retryAt.set(key, nowMs + RELAY_OLD_MS); return false; }
    }
    this.retryAt.set(key, nowMs + RELAY_RETRY_MS);
    return false;
  }

  /**
   * Whether a supervisor may be woken now. One that works, or that waits on
   * its usage limit, hears later. One that asked the reader a question hears
   * news and no progress, or its question would scroll away unanswered.
   */
  private ready(sup: Thread, news: boolean): boolean {
    if (threadIsBusy(sup) || sup.queuedTurns > 0 || threadOnLimit(sup) || this.host.held(sup.id)) return false;
    if (news) return true;
    const last = this.host.items(sup.id, ITEMS_READ).findLast((i) => i.kind === "assistant" || i.kind === "user");
    return !(last?.kind === "assistant" && asksReader(last.text));
  }

  private heard(g: Group, nowMs: number): void {
    for (const m of g.members) {
      // Read again: the reader may have changed the interval while a relay ran.
      const everyMs = this.host.thread(m.t.id)?.checkIn?.everyMs;
      this.save(m.t.id, { everyMs: everyMs === undefined ? m.rec.everyMs : everyMs, at: new Date(nowMs).toISOString(), key: memberKey(m.t, m.now) });
    }
  }

  /** `checkIn.relay`: the members on another machine report to a supervisor here. Null when the body is not one. */
  relayIn(p: CheckInRelay, gone: (t: Thread) => { none: string } | null): AskRelayAnswer | null {
    const reports = readReports(p?.reports);
    if (!reports || typeof p.to !== "string" || typeof p.from?.machineName !== "string") return null;
    const sup = this.host.thread(p.to);
    if (!sup) return { gone: "its supervisor was deleted" };
    const why = gone(sup);
    if (why) return { gone: why.none };
    const news = p.news === true;
    if (!this.ready(sup, news)) return { busy: true };
    const machine = p.from.machineName;
    // Not awaited: a session may take longer to start than the sender waits.
    void this.host.send(sup.id, checkInTurn(reports, { chat: this.host.isChat(sup), machine, news }), { members: reports.map((r) => r.threadId), news, machine });
    return { delivered: true };
  }
}

function supKey(s: Supervisor): string {
  return `${s.machineId ?? ""}:${s.to}`;
}
