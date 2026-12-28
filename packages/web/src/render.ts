/**
 * Paint the state. Two screens: the list of projects and threads, and one
 * open thread. Only one is on a phone screen at a time.
 *
 * The list is rebuilt whole on every paint: a few hundred rows is cheap, and
 * nothing on it holds the reader's input. The thread screen is not — its
 * composer holds text the reader typed and the keyboard that is open on it,
 * so the skeleton is built once and kept, and each timeline row is keyed by
 * item id and rebuilt only when the daemon re-sent that item.
 */
import { UPLOADING_REASON, isLocalItem, localItemMark, type LocalUserItem, approvalFold, askRouteLabel, supervisorTurn, panelBoxes, acceptCommand, commandLabel, cutTag, hiddenPanel, noteFold, shellFailed, shellStatus, spliceTags, tagSpanAt } from "@covey/client";
import { LOD_LABEL, LOD_ORDER, questionAnswers, questionAsks, threadIsBusy, type Lod, type ApprovalItem, type GitHubAction, type GitHubItem, type MergeMethod, type QuestionItem, type SlashCommandInfo, type Attachment, type Thread, type ShellRunItem, type ThreadCommands, type TimelineItem, type ToolCallItem, type UserMessageItem } from "@covey/protocol";
import { commandMenuFor, stepRow, type CommandMenu } from "./commandMenu.js";
import { clear, h, type Child } from "./dom.js";
import { markdownToHtml } from "./markdown.js";
import { panelNode } from "./panelView.js";
import { chatChoice, chatScope, chatTone, projectScope, panelsOf, addressLink, attachmentRows, bindLabel, rowSignature, viewRows, checksLabel, connectionSummary, emptyProjects, findRefs, fleetsOf, projectForms, machineFleet, allThreads, holderOf, isCurrentAddress, outgoingLine, itemActions, itemStateLabel, mediaSrc, openHomes, orderedItems, pendingAttachments, primaryMachine, projectRows, relTime, sheetChoices, sheetKey, sheetNote, sheetRows, sheetTitle, threadFileSrc, threadRefs, threadStatusLabel, threadTone, updateLabel, viewActions, viewReferences, layoutOf, layoutNote, autoSidebarPx, WIDE_FROM_CHOICES, SIDEBAR_MIN_PX, SIDEBAR_MAX_PX, type LayoutPrefs, type Layout, type ItemView, type MachineSlot, type ChatAt, type ProjectRow, type SheetTarget, type State, type ThreadRef, type View } from "./state.js";
import type { ChainRow, LinkForm, LiveAction, PanelBox, TimelineRow } from "@covey/client";

export interface Actions {
  openThread(machine: string, threadId: string): void;
  /**
   * Open a chat (#247): the covey chat from the covey title, or the chat of a
   * fleet or a project from its row. `machine` is the reader's pick when
   * there was a choice to make.
   */
  openChat(at: ChatAt, machine?: string): void;
  back(): void;
  /** Close the thread in the main pane of the wide layout (#342). The list stays. */
  closeThread(): void;
  /** Open the thread above (`-1`) or below (`1`) the open one in the list (#342). */
  stepThread(step: -1 | 1): void;
  send(text: string): void;
  /** Send a message that failed again. */
  retrySend(turnId: string): void;
  /** Take a message that failed back into the composer. */
  editSend(turnId: string): void;
  interrupt(): void;
  respondApproval(item: ApprovalItem, behavior: "allow" | "deny", always: boolean): void;
  respondQuestion(item: QuestionItem, answers: string[]): void;
  newThread(machine: string, projectId: string): void;
  /** A project on more than one machine: show the reader which, or hide it again. */
  chooseMachine(rowKey: string): void;
  toggleFold(rowKey: string): void;
  retry(): void;
  setDraft(machine: string, threadId: string, text: string): void;
  /** Keep the draft and say why it did not go (#336). */
  refuseSend(machine: string, threadId: string, reason: string): void;
  /**
   * Read the files the reader picked and answer the tag of each (#135), or
   * null when nothing attached and nothing failed.
   *
   * The renderer owns the composer, so it puts the tags in the draft itself
   * and nothing else writes there. That matters because the reading takes
   * seconds over a photograph, and a reader who goes on typing meanwhile must
   * not lose what they typed. `draft` is the text as it was when they picked,
   * which is what a tag has to be unique against.
   */
  attachFiles(files: File[], draft: string): Promise<string[] | null>;
  /** The tags of the files waiting on the open thread's draft. */
  attachTags(): string[];
  toggleAddresses(): void;
  /** Pull, rebuild and restart the daemon on `machine`. Asks first. */
  updateMachine(machine: string): void;
  restartMachine(machine: string): void;
  /** Where `machine` listens from now on: `tailnet`, `all`, or `loopback`. */
  setBind(machine: string, bind: string): void;
  /** Take a thread off the list. The TUI can bring it back. */
  archiveThread(machine: string, threadId: string): void;
  /** Put an issue or a pull request on screen (#108). The URL names it. */
  openItem(machine: string, projectId: string, number: number): void;
  /** Run an action a reply offered (#277). The page asks the reader first. */
  runAction(machine: string, threadId: string, action: string): void;
  /** Read the item on screen again. */
  refreshItem(): void;
  /** One act on the item on screen: a review, a comment, a merge, a close or a reopen. */
  actItem(action: GitHubAction): void;
  setItemDraft(text: string): void;
  /**
   * Put a picture on the screen full size, or take it off again (#110).
   *
   * Through the actions rather than in this file, because the back control has
   * to shut it: the route carries a picture as a layer, so the browser's own
   * back, a swipe from the edge, `esc` and a tap all end at one route change
   * (#167).
   */
  openMedia(src: string, alt: string): void;
  closeMedia(): void;
  /** Open the settings sheet over the page, for a conversation or a machine. */
  openSheet(target: SheetTarget): void;
  closeSheet(): void;
  /** Show the choices of one setting, or `""` to go back to the list. */
  sheetPage(page: string): void;
  /** Take a choice on the page the sheet is on. The sheet then closes. */
  sheetChoose(id: string): void;
  /** Take a row that acts instead of opening choices: rename, archive. */
  sheetAct(id: string): void;
  /** Open a folded transcript row, or shut an open one (#149). */
  toggleRow(key: string): void;
  /** Read transcripts at this level of detail from now on (#149). */
  setLod(lod: Lod): void;
  setShowHidden(on: boolean): void;
  /** Change the layout of the page on this device (#342): where the sidebar starts, its width, and whether it is hidden. */
  setLayout(change: Partial<LayoutPrefs>): void;
  /** Show the screen of a running `!` command again, after the reader put it away (#253). */
  showRun(terminalId: string): void;
}

/** How far a row slides to show the button under it, in CSS pixels. Matches `.swipe .archive` in app.css. */
const SWIPE_REVEAL = 88;
/** A drag past this is a swipe; short of it the row goes back. */
const SWIPE_COMMIT = SWIPE_REVEAL / 2;
/** Fingers wobble. Less than this is a tap, or the start of a scroll. */
const SWIPE_SLOP = 8;
/** A finger that rests this long on a thread row holds it, and the sheet comes up (#115). */
const HOLD_MS = 450;

/** Whether a tap is the reader's pointer. Enter sends on a keyboard and breaks a line on a phone. */
const coarse = () => globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;

export class Renderer {
  private list: HTMLElement;
  /** The thread screen; it carries `running` while a `!` command's screen holds it. */
  readonly threadScreen: HTMLElement;
  /** Where `RunPanel` puts the screen of a `!` command, in place of the transcript (#253). */
  readonly runSlot: HTMLElement;
  private header: HTMLElement;
  /** The transcript; a `!` command started here is sized to it. */
  readonly timeline: HTMLElement;
  private composer: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  /** The one line about the message in flight: going, or failed (#335). */
  private sendLine: HTMLElement;
  /** The `draftRev` the composer last read its text at. */
  private shownRev = 0;
  private stopBtn: HTMLButtonElement;
  /** The file picker, never shown: the `+` beside the composer opens it (#135). */
  private fileInput: HTMLInputElement;
  /** The chips over the composer, one per file waiting to go. */
  private attachStrip: HTMLElement;
  /** What the strip was built from, so a paint mid-turn leaves it alone. */
  private shownAttach: string | null = null;
  private banner: HTMLElement;
  /** The `/` popover over the bottom of the timeline. */
  private menuEl: HTMLElement;
  /** What the popover shows, while it is open. */
  private menu: CommandMenu | null = null;
  private menuIndex = 0;
  /** The token the reader dismissed with escape; the popover stays shut until the token changes. */
  private menuClosedFor: string | null = null;
  /** The open thread's commands, as of the last paint. */
  private commands: ThreadCommands = null;
  /** One painted transcript row, by its key. `sig` says when to rebuild it. */
  private rows = new Map<string, { sig: string; el: HTMLElement }>();
  private activity: HTMLElement;
  /** `machine:thread` of the view the skeleton holds. */
  private shownThread: string | null = null;
  /** The reader is at the end, so a new row scrolls into view. */
  private atBottom = true;
  /** The `machine:thread` whose row is slid open, showing its button. */
  private swiped: string | null = null;
  /** A drag or a hold just ended, so the click that follows it is not a tap. */
  private suppressClick = false;
  /** The issue or pull request screen (#108): a header, a scrolling body, and the bar of acts. */
  private itemScreen: HTMLElement;
  private itemHeader: HTMLElement;
  private itemBody: HTMLElement;
  private itemBar: HTMLElement;
  private itemDraft: HTMLTextAreaElement;
  /** The item the body was built from, so a paint that changed nothing keeps the scroll. */
  private shownItem: { key: string; item: GitHubItem | null; error: string | null; loading: boolean } | null = null;
  /** How the Merge button merges. A select beside it changes this. */
  private mergeMethod: MergeMethod = "merge";
  /** The item's act was in flight at the last paint, so the paint that ends it takes the draft the state holds. */
  private itemWasBusy = false;
  /** An image full size over the page (#110). A tap anywhere shuts it. */
  private lightbox: HTMLElement;
  private lightboxImg: HTMLImageElement;
  /** How markdown loads its media: a GitHub attachment through the daemon, with the page's token. */
  private markdown: { media: (url: string) => string; references?: LinkForm[] };
  /**
   * Where the bytes of a file dropped on the open thread are (#135). Set at
   * each paint, because it names the daemon that holds the thread on screen,
   * which is not always the daemon that served the page.
   */
  private fileSrc: (threadId: string, path: string) => string = () => "";
  /** The settings sheet over the page (#117): a scrim, and a panel at the foot. */
  private sheet: HTMLElement;
  private sheetPanel: HTMLElement;
  /** What the panel was built from, so a paint mid-turn leaves the sheet alone. */
  private shownSheet: string | null = null;
  /**
   * The main pane of the wide layout when it holds no thread and no item
   * (#342): the settings page, or the summary panels. `paintAside` builds it
   * off the page and takes it only when its HTML changed, as for the list.
   */
  private aside: HTMLElement;
  /** The HTML of the aside the page holds, and which page it was. */
  private shownAside: string | null = null;
  private shownAsideKind: "settings" | "summary" | null = null;
  /** The reader drags the width slider: no paint may replace it or move the sidebar meanwhile. */
  private sliding = false;
  /** The HTML of the list the page holds, so a paint that changed nothing leaves it alone. */
  private shownList: string | null = null;
  /** The state of the last paint, for the keys the window listens to. */
  private last: State | null = null;

  /**
   * `token` is the one the page holds for a LAN address, so the media route
   * can authenticate an `<img>` request; a tailnet or a loopback page holds
   * none and needs none.
   */
  constructor(private root: HTMLElement, private a: Actions, token: string | undefined = undefined) {
    this.markdown = { media: (url) => mediaSrc(url, token) };
    this.banner = h("div", { class: "banner hidden", onclick: () => this.a.retry() });
    this.list = h("main", { class: "list" });
    this.header = h("header", { class: "thread-header" });
    this.timeline = h("div", { class: "timeline" });
    this.activity = h("div", { class: "activity" }, h("span", { class: "spinner" }), " working");
    this.composer = h("textarea", { class: "composer", rows: "1", placeholder: "Message", enterkeyhint: "send" });
    this.sendBtn = h("button", { class: "send", type: "button", "aria-label": "Send" }, "↑");
    this.stopBtn = h("button", { class: "stop", type: "button", "aria-label": "Stop" }, "■");
    // A tap on a row must not take the focus, and with it the keyboard, off the composer.
    this.menuEl = h("div", { class: "cmd-menu hidden", role: "listbox", onmousedown: (ev) => ev.preventDefault() });
    // One button, not two. A phone's own picker already offers the camera
    // beside the photo roll, and it offers a file from anywhere else as well;
    // two buttons would be covey deciding which of those the reader wanted.
    // No `accept`: a log or a patch is as much use to the agent as a photo.
    this.fileInput = h("input", { type: "file", multiple: true, class: "file-input", "aria-hidden": "true", tabindex: "-1" });
    const attachBtn = h("button", { class: "attach", type: "button", "aria-label": "Attach a file", onclick: () => this.fileInput.click() }, "+");
    this.attachStrip = h("div", { class: "attach-strip hidden" });
    this.threadScreen = h("main", { class: "thread hidden" }, this.header, this.timeline, this.runSlot = h("section", { class: "run-panel hidden" }),
      h("div", { class: "composer-bar" }, this.menuEl, this.attachStrip, this.sendLine = h("div", { class: "send-line hidden", role: "status" }),
        h("div", { class: "composer-row" }, attachBtn, this.composer, this.stopBtn, this.sendBtn), this.fileInput));
    this.itemHeader = h("header", { class: "thread-header" });
    this.itemBody = h("div", { class: "item-body" });
    this.itemDraft = h("textarea", { class: "composer", rows: "2", placeholder: "Comment, or the text of a review" });
    this.itemDraft.addEventListener("input", () => this.a.setItemDraft(this.itemDraft.value));
    this.itemBar = h("div", { class: "item-bar" });
    this.itemScreen = h("main", { class: "item hidden" }, this.itemHeader, this.itemBody, this.itemBar);
    this.lightboxImg = h("img", { alt: "" });
    this.lightbox = h("div", { class: "lightbox hidden", onclick: () => this.a.closeMedia() }, this.lightboxImg);
    this.sheetPanel = h("div", { class: "sheet-panel", role: "dialog", "aria-modal": "true" });
    // A tap on the scrim, and only on the scrim, shuts the sheet.
    this.sheet = h("div", { class: "sheet hidden", onclick: (ev) => { if (ev.target === this.sheet) this.a.closeSheet(); } }, this.sheetPanel);
    this.aside = h("main", { class: "aside hidden" });
    root.append(this.banner, this.list, this.threadScreen, this.itemScreen, this.aside, this.lightbox, this.sheet);
    // A `#N` anywhere in the transcript, or in an item's own text, opens that
    // item, and an inline image opens full size. One listener per surface;
    // the anchor carries only the number, the image its own source.
    this.timeline.addEventListener("click", (ev) => this.refClick(ev));
    this.itemBody.addEventListener("click", (ev) => this.refClick(ev));
    addEventListener("keydown", (ev) => this.windowKey(ev));

    this.timeline.addEventListener("scroll", () => {
      const t = this.timeline;
      this.atBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
    });
    this.composer.addEventListener("input", () => this.draftChanged());
    this.composer.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      // While the popover is open it takes the keys that mean "choose", and
      // nothing else: every other key edits the draft, and editing the draft
      // is what filters the list.
      if (this.menu) {
        if (ev.key === "Escape") { ev.preventDefault(); this.menuClosedFor = this.menu.token; this.paintMenu(); return; }
        if (this.menu.commands.length > 0) {
          if (ev.key === "ArrowUp" || ev.key === "ArrowDown") { ev.preventDefault(); this.menuIndex = stepRow(this.menuIndex, ev.key === "ArrowUp" ? -1 : 1, this.menu.commands.length); this.paintMenu(); return; }
          if ((ev.key === "Tab" && !ev.shiftKey) || (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey)) {
            ev.preventDefault();
            this.takeCommand(this.menu.commands[this.menuIndex]!);
            return;
          }
        }
      }
      // A chip is one key to delete, not one key per character: backspace owns
      // the end of a chip and the inside of it, delete owns the start and the
      // inside, and a selection means the reader asked for something else.
      if (ev.key === "Backspace" || ev.key === "Delete") {
        const c = this.composer;
        if (c.selectionStart !== c.selectionEnd) return;
        const span = tagSpanAt(c.value, c.selectionStart, this.a.attachTags(), ev.key === "Backspace");
        if (!span) return;
        ev.preventDefault();
        const cut = cutTag(c.value, span);
        c.value = cut.value;
        c.setSelectionRange(cut.caret, cut.caret);
        this.draftChanged();
        return;
      }
      if (ev.key !== "Enter") return;
      const sends = (ev.ctrlKey || ev.metaKey) || (!ev.shiftKey && !coarse());
      if (sends) { ev.preventDefault(); this.submit(); }
    });
    this.sendBtn.addEventListener("click", () => this.submit());
    this.stopBtn.addEventListener("click", () => this.a.interrupt());

    // Three ways to hand the page a file, and all three end at `attach` (#135):
    // the picker on a phone, a paste on a desktop, and a drag onto the page.
    this.fileInput.addEventListener("change", () => {
      this.attach([...this.fileInput.files ?? []]);
      // The picker keeps the last choice, and then picking it again fires no
      // change event, so the reader cannot attach the same photograph twice.
      this.fileInput.value = "";
    });
    this.composer.addEventListener("paste", (ev) => {
      const files = [...(ev as ClipboardEvent).clipboardData?.files ?? []];
      // A paste that carries text as well is a paste of text: a copied cell or
      // a copied line of HTML brings an image along that nobody asked for.
      if (files.length === 0 || (ev as ClipboardEvent).clipboardData?.types.includes("text/plain")) return;
      ev.preventDefault();
      this.attach(files);
    });
    for (const kind of ["dragover", "dragenter"]) {
      this.threadScreen.addEventListener(kind, (ev) => {
        if (!(ev as DragEvent).dataTransfer?.types.includes("Files")) return;
        ev.preventDefault();
        this.threadScreen.classList.add("dropping");
      });
    }
    for (const kind of ["dragleave", "dragend"]) {
      this.threadScreen.addEventListener(kind, (ev) => { if (ev.target === this.threadScreen) this.threadScreen.classList.remove("dropping"); });
    }
    this.threadScreen.addEventListener("drop", (ev) => {
      const files = [...(ev as DragEvent).dataTransfer?.files ?? []];
      this.threadScreen.classList.remove("dropping");
      if (files.length === 0) return;
      ev.preventDefault();
      this.attach(files);
    });
  }

  private submit() {
    const text = this.composer.value.trim();
    if (!text) return;
    // The page is still reading a file, or still pushing one up the link: the
    // message is not whole until its files are. Say so, and keep the draft (#336).
    if (this.reading) {
      if (this.shownThread) { const [machine, threadId] = splitKey(this.shownThread); this.a.refuseSend(machine, threadId, UPLOADING_REASON); }
      return;
    }
    if (this.sendBtn.disabled) return;
    // The composer empties at once and the message goes into the transcript,
    // marked while it goes. A failure keeps it there, with its files.
    this.a.send(text);
    this.atBottom = true;
  }

  /** Whether the page is still reading or uploading a file for this draft. */
  private reading = false;

  /**
   * Read the files the reader handed over and put a chip for each in the draft.
   *
   * The reading and the scaling happen off the main thread's next paint, and on
   * a phone they take real time — seconds over a 12 MP photograph — so the
   * composer says what it is doing and the send waits for it.
   */
  private async attach(files: File[]) {
    if (files.length === 0) return;
    const c = this.composer;
    const tags = await this.a.attachFiles(files, c.value);
    if (!tags?.length) return;
    // `c.value` is read again here, and not carried across the await: scaling a
    // 12 MP photograph takes seconds, and the reader types through them.
    const next = spliceTags(c.value, c.selectionStart, tags);
    c.value = next.value;
    c.setSelectionRange(next.caret, next.caret);
    this.draftChanged();
    // A picker on a phone took the focus with it; the reader goes on typing.
    if (!coarse()) c.focus();
  }

  /** Take one chip out of the draft, for the × on it. The file goes with it. */
  private cutChip(tag: string) {
    const c = this.composer;
    const span = tagSpanAt(c.value, c.value.indexOf(tag) + tag.length, [tag], true);
    if (!span) return;
    const cut = cutTag(c.value, span);
    c.value = cut.value;
    c.setSelectionRange(cut.caret, cut.caret);
    this.draftChanged();
  }

  /**
   * The chips over the composer: one per file waiting to go, and the line the
   * composer says while it reads or sends.
   *
   * A chip is the word in the draft as well, and deleting either drops the
   * file. The strip is here because a thumb cannot put a caret inside
   * `[shot.png]`, and because it is where a failure gets room to say what went
   * wrong.
   */
  private paintAttachStrip(s: State, machine: string, threadId: string) {
    const atts = pendingAttachments(s, machine, threadId);
    const tags = [...new Set(atts.map((a) => a.tag))];
    const key = `${s.attaching ?? ""}\n${tags.join("\n")}`;
    if (this.shownAttach === key) return;
    this.shownAttach = key;
    clear(this.attachStrip);
    this.attachStrip.classList.toggle("hidden", tags.length === 0 && !s.attaching);
    if (s.attaching) this.attachStrip.append(h("span", { class: "attach-busy" }, h("span", { class: "spinner" }), " ", s.attaching));
    for (const tag of tags) {
      const first = atts.find((a) => a.tag === tag)!;
      const label = tag.slice(1, -1);
      this.attachStrip.append(h("span", { class: `attach-chip${first.failed ? " failed" : ""}` },
        h("span", { class: "name" }, label),
        h("button", { type: "button", class: "x", "aria-label": `Remove ${first.name}`, onclick: () => this.cutChip(tag) }, "×"),
      ));
    }
  }

  /**
   * The draft, and the line about a send the composer refused (#336).
   *
   * The send waits while the page reads a photograph or pushes one up the
   * link, because the message is not whole until its files are. When covey
   * rewrote the draft (a send emptied it, or an edit put a message back), the
   * composer reads it again.
   */
  private paintOutbox(s: State, v: View, key: string) {
    if (this.shownRev !== s.draftRev) {
      const now = s.drafts.get(key) ?? "";
      if (this.composer.value !== now) { this.composer.value = now; this.grow(); this.paintMenu(); }
    }
    this.shownRev = s.draftRev;
    this.reading = !!s.attaching;
    this.sendBtn.disabled = !!s.attaching;
    const line = outgoingLine(s, v.machine, v.threadId);
    this.sendLine.textContent = line ?? "";
    this.sendLine.classList.toggle("hidden", !line);
    this.sendLine.classList.toggle("failed", !!line);
  }

  /** The draft is different: size the box, keep the text, and refilter the popover. */
  private draftChanged() {
    this.grow();
    if (this.shownThread) { const [machine, threadId] = splitKey(this.shownThread); this.a.setDraft(machine, threadId, this.composer.value); }
    this.paintMenu();
  }

  /**
   * Take a row: the draft becomes the name and a space, which is no longer a
   * bare name, so the popover closes. The reader goes on to the arguments.
   */
  private takeCommand(c: SlashCommandInfo) {
    const { value, caret } = acceptCommand(c);
    this.composer.value = value;
    this.composer.setSelectionRange(caret, caret);
    this.composer.focus();
    this.draftChanged();
  }

  /**
   * Paint the popover for the draft in the box. Called on every keystroke,
   * and again when the thread's list changes under an open popover: the SDK
   * pushes a new one when it finds more skills.
   */
  private paintMenu() {
    const next = commandMenuFor(this.composer.value, this.commands);
    if (!next || next.token === this.menuClosedFor) {
      this.menu = null;
      this.menuEl.classList.add("hidden");
      clear(this.menuEl);
      return;
    }
    // A new token starts at the top, and forgets the escape that shut the old one.
    if (this.menu?.token !== next.token) { this.menuIndex = 0; this.menuClosedFor = null; }
    this.menuIndex = stepRow(this.menuIndex, 0, next.commands.length);
    this.menu = next;
    clear(this.menuEl);
    this.menuEl.classList.remove("hidden");
    if (next.commands.length === 0) {
      this.menuEl.append(h("div", { class: "cmd-empty" }, next.empty));
      return;
    }
    let chosen: HTMLElement | null = null;
    next.commands.forEach((c, i) => {
      const selected = i === this.menuIndex;
      const row = h("div", { class: `cmd-row${selected ? " selected" : ""}`, role: "option", "aria-selected": selected ? "true" : "false", onclick: () => this.takeCommand(c) },
        h("span", { class: "name" }, commandLabel(c)),
        c.description ? h("span", { class: "hint" }, c.description) : null,
      );
      this.menuEl.append(row);
      if (selected) chosen = row;
    });
    // The list scrolls; the highlighted row stays on screen.
    (chosen as HTMLElement | null)?.scrollIntoView?.({ block: "nearest" });
  }

  private grow() {
    const c = this.composer;
    c.style.height = "auto";
    // `scrollHeight` leaves out the border, and the box holds it, so a height
    // of `scrollHeight` alone is two pixels short. A desktop browser with
    // classic scroll bars then paints one beside an empty composer.
    const border = c.offsetHeight - c.clientHeight;
    c.style.height = `${Math.min(c.scrollHeight + border, window.innerHeight * 0.4)}px`;
  }

  /**
   * The keys of the whole window. Escape closes the top layer: the picture,
   * then the sheet. In the wide layout it then closes the settings page or the
   * open thread, but only when the composer is empty, so the key never takes
   * away text that the reader typed. Alt+up and alt+down go to the thread
   * above and below in the list (#342).
   */
  private windowKey(ev: KeyboardEvent) {
    const s = this.last;
    if (ev.key === "Escape") {
      if (!this.lightbox.classList.contains("hidden")) { this.a.closeMedia(); return; }
      if (!this.sheet.classList.contains("hidden")) { this.a.closeSheet(); return; }
      // The composer's own escape (the `/` popover) already took this key.
      if (ev.defaultPrevented || !s?.wide || s.item) return;
      if (s.showAddresses) { this.a.toggleAddresses(); return; }
      if (s.view && this.composer.value === "") this.a.closeThread();
      return;
    }
    // ctrl+\ hides and shows the sidebar. A sidebar with nothing open beside
    // it stays on the screen, so there the key changes only the preference.
    if (ev.key === "\\" && ev.ctrlKey && !ev.altKey && !ev.metaKey && s?.wide) {
      ev.preventDefault();
      this.a.setLayout({ sidebarHidden: !s.layout.sidebarHidden });
      return;
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === "ArrowUp" || ev.key === "ArrowDown") && s?.wide) {
      ev.preventDefault();
      this.a.stepThread(ev.key === "ArrowUp" ? -1 : 1);
    }
  }

  paint(s: State) {
    this.last = s;
    this.paintBanner(s);
    // The sheet sits over every screen, so it is painted before the one under
    // it is chosen and it survives a move between them.
    this.paintSheet(s);
    // The item sits over whatever it was opened from. The thread under it is
    // not painted meanwhile; its rows are keyed, so the return folds in what
    // arrived. A thread that is no longer on screen loses its skeleton, so a
    // return to it starts clean.
    this.paintLightbox(s.media);
    // `layoutOf` decides which screens are on the page, and node tests it:
    // narrow is one screen, wide is the list beside the main pane (#342).
    const layout = layoutOf(s);
    this.root.classList.toggle("wide", s.wide);
    // A hidden sidebar gives the main pane the whole width.
    this.root.classList.toggle("no-sidebar", s.wide && !layout.list);
    // A width the reader chose wins over the automatic steps in `app.css`.
    if (this.sliding) { /* the slider's own `input` handler sets the width */ }
    else if (s.layout.sidebarPx === null) this.root.style.removeProperty("--sidebar-w");
    else this.root.style.setProperty("--sidebar-w", `${s.layout.sidebarPx}px`);
    this.list.classList.toggle("hidden", !layout.list);
    this.itemScreen.classList.toggle("hidden", layout.main !== "item");
    this.threadScreen.classList.toggle("hidden", layout.main !== "thread");
    this.aside.classList.toggle("hidden", layout.main !== "settings" && layout.main !== "summary");
    if (!s.view) { this.shownThread = null; this.commands = null; }
    if (layout.list) this.paintList(s, layout);
    if (layout.main === "item") { this.paintItem(s, s.item!); return; }
    this.shownItem = null;
    if (layout.main === "thread") this.paintThread(s, s.view!);
    else if (layout.main === "settings" || layout.main === "summary") this.paintAside(s, layout.main);
  }

  /**
   * The button that hides and shows the sidebar, at the left of each main
   * pane's header. `app.css` shows it only in the wide layout. The choice is
   * kept on the device, so the next thread opens the same way.
   */
  private sidebarToggle(s: State): HTMLElement {
    const hidden = s.layout.sidebarHidden;
    return h("button", {
      class: `sidebar-toggle${hidden ? " off" : ""}`, type: "button",
      "aria-label": hidden ? "Show the sidebar" : "Hide the sidebar", title: hidden ? "Show the sidebar (ctrl+\\)" : "Hide the sidebar (ctrl+\\)",
      onclick: () => this.a.setLayout({ sidebarHidden: !hidden }),
    }, "◧");
  }

  /**
   * The main pane of the wide layout with no thread in it (#342): the settings
   * page, or the panels with `place: "summary"` and one line of help. The page
   * has no summary pane of its own, so this pane is it.
   */
  private paintAside(s: State, kind: "settings" | "summary") {
    // Built off the page and taken only when its HTML changed, as the list is:
    // a paint rebuilt under the pointer ends a drag of the width slider, and
    // the settings page lost its scroll on each event of a daemon.
    const next = h("div", {});
    if (kind === "settings") {
      next.append(
        h("header", { class: "thread-header" },
          this.sidebarToggle(s),
          h("div", { class: "text" }, h("div", { class: "title" }, "Settings")),
          h("button", { class: "close-pane", type: "button", "aria-label": "Close the settings", onclick: () => this.a.toggleAddresses() }, "✕")),
        h("div", { class: "aside-body" }, this.settingsPanel(s, false)));
    } else {
      const body = h("div", { class: "aside-body" });
      for (const b of panelBoxes(panelsOf(s), "summary")) body.append(panelNode(b));
      body.append(h("p", { class: "aside-help" }, "Choose a thread, or press the covey title to talk to covey."));
      next.append(body);
    }
    const html = next.innerHTML;
    if (html === this.shownAside || this.sliding) return;
    const top = this.shownAsideKind === kind ? this.aside.querySelector(".aside-body")?.scrollTop ?? 0 : 0;
    this.shownAside = html;
    this.shownAsideKind = kind;
    clear(this.aside);
    this.aside.append(...next.childNodes);
    const body = this.aside.querySelector(".aside-body");
    if (body) body.scrollTop = top;
  }

  /**
   * Paint the picture the state says is open, or take the last one down.
   *
   * The source is set only when it changes: assigning the same `src` again
   * makes the browser fetch and decode the picture a second time, and a paint
   * runs on every frame of a turn.
   */
  private paintLightbox(media: { src: string; alt: string } | null) {
    if (!media) {
      if (this.lightbox.classList.contains("hidden")) return;
      this.lightbox.classList.add("hidden");
      this.lightboxImg.removeAttribute("src");
      return;
    }
    if (this.lightboxImg.getAttribute("src") !== media.src) this.lightboxImg.src = media.src;
    this.lightboxImg.alt = media.alt;
    this.lightbox.classList.remove("hidden");
  }

  /** A click on a `#N` anchor opens the item of the thread on screen, or of the item on screen; one on an image opens it full size. */
  private refClick(ev: Event) {
    const target = ev.target as HTMLElement | null;
    if (target instanceof HTMLImageElement && target.classList.contains("media")) { ev.preventDefault(); this.a.openMedia(target.currentSrc || target.src, target.alt); return; }
    const act = target?.closest?.("a.action") as HTMLElement | null;
    if (act) {
      ev.preventDefault();
      const scope = this.actionScope?.();
      const id = act.dataset.action;
      if (scope && id) this.a.runAction(scope.machine, scope.threadId, id);
      return;
    }
    const a = target?.closest?.("a.ref") as HTMLElement | null;
    if (!a) return;
    ev.preventDefault();
    const number = Number(a.dataset.number);
    if (!number) return;
    const scope = this.refScope?.();
    if (scope) this.a.openItem(scope.machine, scope.projectId, number);
  }

  /** The live actions of the conversation on screen (#277); only the agent's own reply reads them. */
  private actions: ReadonlyMap<string, LiveAction> = new Map();

  /** The conversation on screen, for an action link (#277). */
  private actionScope: (() => { machine: string; threadId: string }) | null = null;

  /** Where a `#N` points: set by the paint of the surface that holds the anchor. */
  private refScope: (() => { machine: string; projectId: string } | null) | null = null;

  private paintBanner(s: State) {
    const b = this.banner;
    const c = connectionSummary(s);
    if (c.state === "connected") { b.classList.add("hidden"); return; }
    b.classList.remove("hidden");
    b.className = `banner ${c.state}`;
    b.textContent = c.text;
  }

  /**
   * Paint the list, but only when what it shows changed.
   *
   * The wide layout shows the list beside an open thread, and a streaming
   * turn paints every frame. A list rebuilt on each frame replaces the row
   * under the pointer between `pointerdown` and `pointerup`, so the click goes
   * nowhere, and a sidebar panel loses its scroll (#342). So the list is built
   * off the page, and the page takes it only when its HTML differs from the
   * last one built. Each handler reads only what its element's attributes
   * show (a row's `data-key`, a button's `data-homes`), so equal HTML is an
   * equal list. The build costs what the phone's list always cost per paint.
   */
  private paintList(s: State, layout: Layout) {
    const next = h("div", {});
    this.buildList(next, s, layout);
    const html = next.innerHTML;
    // The narrow layout holds the settings page, and its slider, in the list.
    if (html === this.shownList || this.sliding) return;
    this.shownList = html;
    const panels = this.list.querySelector(".side-panels");
    const panelTop = panels?.scrollTop ?? 0;
    clear(this.list);
    this.list.append(...next.childNodes);
    const after = this.list.querySelector(".side-panels");
    if (after) after.scrollTop = panelTop;
  }

  private buildList(list: HTMLElement, s: State, layout: Layout) {
    const primary = primaryMachine(s);
    const name = primary?.info?.name ?? location.hostname;
    const others = s.machines.size - 1;
    list.append(h("header", { class: "list-header" },
      this.chatTitle(s),
      h("span", { class: "machine" }, name, others > 0 ? ` +${others}` : ""),
      h("button", { class: "settings-btn", type: "button", "aria-label": "Settings", onclick: () => this.a.toggleAddresses() }, "⚙"),
    ));
    // The panels of extensions (#249), under the header. The narrow layout has
    // no summary pane, so both places paint here; the wide layout puts only
    // the sidebar's here, in a box of its own height, and the rest in the main pane.
    const boxes = panelBoxes(panelsOf(s), layout.listPanels);
    if (s.wide && boxes.length > 0) list.append(h("div", { class: "side-panels" }, ...boxes.map((b) => this.sidePanel(s, b))));
    else for (const b of boxes) list.append(panelNode(b));
    this.chatRows(list, s);
    if (layout.listSettings) { list.append(this.settingsPanel(s, true)); return; }
    const rows = projectRows(s);
    if (rows.length === 0) {
      // Which of the two it is — nothing to show, or a machine that did not
      // answer — is `emptyProjects`, shared with the app so both clients say
      // one thing about one state.
      const note = emptyProjects(s);
      list.append(h("p", { class: "empty" }, note.title, note.hint ? h("small", {}, ` ${note.hint}`) : null));
      return;
    }
    const showMachine = s.machines.size > 1;
    // A fleet is a real line, so the same repository cloned at work and at
    // home is two rows here. The page has no fleet screen the way the
    // app does, so the fleet is a word on the row instead — without it the
    // two rows differ only by the machines under them.
    const showFleet = fleetsOf(s).length > 1;
    for (const row of rows) {
      const folded = s.folded.has(row.key);
      const count = row.waiting > 0 ? h("span", { class: "count waiting" }, String(row.waiting)) : row.active > 0 ? h("span", { class: "count busy" }, String(row.active)) : null;
      const homes = openHomes(row);
      list.append(h("div", { class: "project" },
        // A tap on the row opens the project's chat, and the chevron folds the row.
        h("div", { class: "project-row", "data-key": row.key, onclick: () => row.homes.length ? this.a.openChat(`project:${row.key}`) : this.a.toggleFold(row.key) },
          this.foldButton(row, folded),
          this.chatDot(s, row),
          // A row that works from a named branch says which. Two rows of one
          // repository differ only in the base, and the reader has to see
          // whether this thread starts from `main` or from a feature branch.
          h("span", { class: "title" }, row.title,
            showFleet ? h("small", { class: "fleet" }, ` ${row.fleet}`) : null,
            row.base ? h("small", { class: "base" }, ` · ${row.base}`) : null,
            showMachine && row.homes.length ? h("small", { class: "homes" }, ` ${row.homes.map((x) => x.machineName).join(" · ")}`) : null),
          count,
          homes.length === 0 ? null : h("button", { class: "new", type: "button", "aria-label": "New thread", "data-homes": homes.map((x) => `${x.machine} ${x.project.id}`).join(" "), onclick: (ev) => {
            ev.stopPropagation();
            if (homes.length === 1) this.a.newThread(homes[0]!.machine, homes[0]!.project.id); else this.a.chooseMachine(row.key);
          } }, "+"),
        ),
        s.choosing === row.key ? this.chooser(row) : this.chatChooser(s, `project:${row.key}`),
        folded ? null : h("div", { class: "threads" },
          ...(row.threads.length === 0 ? [h("div", { class: "none" }, "no threads")] : row.threads.map((t) => this.threadRow(t, showMachine))),
        ),
      ));
    }
    if (s.wide) list.append(this.machinesRow(s));
  }

  /**
   * A panel in the sidebar of the wide layout. A click on its title folds it
   * to that title, so the threads get more rows. The list keeps the fold in
   * its own set, under a key that no project can have.
   */
  private sidePanel(s: State, b: PanelBox): HTMLElement {
    const key = `panel:${b.key}`;
    const el = panelNode(b);
    const title = el.querySelector(".panel-title");
    title?.classList.add("fold");
    title?.addEventListener("click", () => this.a.toggleFold(key));
    if (s.folded.has(key)) el.classList.add("folded");
    return el;
  }

  /**
   * The machines, on one row at the foot of the sidebar (#342), each with the
   * dot of its connection. A click opens that machine's settings sheet.
   */
  private machinesRow(s: State): HTMLElement {
    return h("div", { class: "machines-row" },
      h("span", { class: "label" }, "machines"),
      ...[...s.machines.values()].map((m) => h("button", {
        type: "button", class: `machine conn-${m.conn}`, title: m.conn, "data-machine": m.key,
        disabled: m.conn !== "connected",
        onclick: () => this.a.openSheet({ kind: "machine", machine: m.key }),
      }, h("span", { class: "dot" }), m.name)));
  }

  /**
   * The covey title (#247): a tap opens the covey chat. The chat's dot is
   * painted only while it has something to say, so the title reads as it
   * always did until the chat needs the reader.
   */
  private chatTitle(s: State): HTMLElement {
    const tone = chatTone(s, chatScope(s, "covey"));
    return h("button", { class: `brand${tone ? ` tone-${tone}` : ""}`, type: "button", "aria-label": "Open the covey chat", onclick: () => this.a.openChat("covey") },
      tone ? h("span", { class: "dot" }) : null,
      "covey");
  }

  /** The fleets, each a way into its chat, when there is more than one; and the picks of a machine for these chats. */
  private chatRows(list: HTMLElement, s: State): void {
    const fleets = fleetsOf(s);
    if (fleets.length > 1) {
      list.append(h("div", { class: "fleet-row" },
        h("span", { class: "label" }, "fleets"),
        ...fleets.map((f) => {
          const tone = chatTone(s, { level: "fleet", fleet: f });
          return h("button", { type: "button", class: tone ? `tone-${tone}` : "", "data-fleet": f, "aria-label": `Open the chat of the fleet ${f}`, onclick: () => this.a.openChat(`fleet:${f}`) },
            tone ? h("span", { class: "dot" }) : null, f);
        })));
    }
    for (const at of ["covey", ...fleets.map((f) => `fleet:${f}`)] as ChatAt[]) { const pick = this.chatChooser(s, at); if (pick) list.append(pick); }
  }

  /** The dot of a project's chat, while it has something to say. */
  private chatDot(s: State, row: ProjectRow): HTMLElement | null {
    const tone = chatTone(s, projectScope(row));
    return tone ? h("span", { class: `chat-dot tone-${tone}`, title: "the chat of this project" }, h("span", { class: "dot" })) : null;
  }

  private foldButton(row: ProjectRow, folded: boolean): HTMLElement {
    return h("button", { class: "chevron", type: "button", "aria-label": `${folded ? "Unfold" : "Fold"} ${row.title}`, "aria-expanded": String(!folded), onclick: (ev) => { ev.stopPropagation(); this.a.toggleFold(row.key); } }, folded ? "›" : "⌄");
  }

  /** Which machine a chat starts on, while the reader is choosing. */
  private chatChooser(s: State, at: ChatAt): HTMLElement | null {
    const pick = chatChoice(s, at);
    if (!pick) return null;
    return h("div", { class: "chooser" },
      h("span", { class: "label" }, pick.title),
      ...pick.keys.map((key) => h("button", { type: "button", "data-machine": key, onclick: () => this.a.openChat(at, key) }, s.machines.get(key)?.name ?? key)),
    );
  }

  /** Which machine a new thread on a shared project goes to. */
  private chooser(row: ProjectRow): HTMLElement {
    return h("div", { class: "chooser" },
      h("span", { class: "label" }, "New thread on"),
      ...openHomes(row).map((x) => h("button", { type: "button", "data-home": `${x.machine} ${x.project.id}`, onclick: () => this.a.newThread(x.machine, x.project.id) }, x.machineName)),
    );
  }

  /**
   * The other ways to reach this daemon. Each one is a link that carries the
   * token, because the address the reader is on now cannot hand its token to
   * another: the browser keeps it per address. One tap on the LAN address
   * from the tailnet page, and the LAN address keeps the token from then on.
   */
  private settingsPanel(s: State, titled: boolean): HTMLElement {
    const panel = h("div", { class: "settings" }, titled ? h("h2", {}, "Settings") : null);
    panel.append(h("h3", {}, "Detail"), this.lodPanel(s), this.hiddenRow(s));
    panel.append(h("h3", {}, "Layout"), this.layoutPanel(s));
    panel.append(h("h3", {}, "Machines"));
    for (const m of s.machines.values()) panel.append(this.machineCard(s, m));
    if (s.machines.size === 1) panel.append(h("p", { class: "hint" }, "Other machines appear here once the TUI starts the web server on this one; it hands over the list."));
    panel.append(h("h3", {}, "Get LAN address"));
    if (!s.access) { panel.append(h("p", { class: "empty" }, primaryMachine(s)?.conn === "connected" ? "asking the machine…" : "connect first")); return panel; }
    panel.append(h("p", { class: "hint" }, "A tailnet address needs no token. Open another address from here one time and it keeps the token."));
    const label = { tailnet: "tailnet", lan: "LAN", mdns: "LAN name" } as const;
    for (const a of s.access.addresses) {
      const current = isCurrentAddress(a.url, location.origin);
      const row = h("div", { class: `address${a.reachable ? "" : " unreachable"}${current ? " current" : ""}` },
        h("span", { class: "kind" }, label[a.kind]),
        current ? h("span", { class: "url" }, a.url, h("small", {}, " · this one")) : h("a", { class: "url", href: addressLink(a, s.access.token) }, a.url),
        a.reachable ? null : h("small", { class: "why" }, "the daemon does not listen here; start it with --bind all"),
      );
      panel.append(row);
    }
    if (s.access.addresses.length === 0) panel.append(h("p", { class: "empty" }, "This machine has no tailnet and no LAN address."));
    return panel;
  }

  /**
   * Whether this device paints the threads covey hides: its own automated
   * reviewers.
   *
   * A preference of the device, beside `lod` and for the same reason. The words
   * are `hiddenPanel` in `@covey/client`, because the TUI and the app offer the
   * same switch and one of the three had to own the sentence.
   */
  private hiddenRow(s: State): HTMLElement {
    const panel = hiddenPanel(allThreads(s), s.showHidden);
    return h("div", { class: "lod" },
      h("button", {
        type: "button",
        class: s.showHidden ? "chosen" : "",
        onclick: () => this.a.setShowHidden(!s.showHidden),
      }, panel.label, h("small", {}, panel.hint)),
    );
  }

  /**
   * The layout of the page on this device (#342): the window width where the
   * sidebar starts, the width of the sidebar, and whether it shows beside an
   * open thread. A preference of the device, beside `lod`.
   */
  private layoutPanel(s: State): HTMLElement {
    const L = s.layout;
    const chip = (label: string, chosen: boolean, act: () => void) =>
      h("button", { type: "button", class: chosen ? "chosen" : "", onclick: act }, label);
    const from = h("div", { class: "choices", role: "group", "aria-label": "Sidebar from" },
      ...WIDE_FROM_CHOICES.map((px) => chip(`${px} px`, L.wideFrom === px, () => this.a.setLayout({ wideFrom: px }))),
      chip("Never", L.wideFrom === null, () => this.a.setLayout({ wideFrom: null })));
    const auto = autoSidebarPx(window.innerWidth);
    const range = h("input", { type: "range", min: String(SIDEBAR_MIN_PX), max: String(SIDEBAR_MAX_PX), step: "10", value: String(L.sidebarPx ?? auto), "aria-label": "Sidebar width" });
    range.addEventListener("change", () => { this.sliding = false; this.a.setLayout({ sidebarPx: Number(range.value) }); });
    // A drag that ends with no `change` (the value did not move) must not hold the paints back.
    const stop = () => { if (this.sliding) { this.sliding = false; this.a.setLayout({}); } };
    range.addEventListener("pointerup", stop);
    range.addEventListener("blur", stop);
    const width = h("div", { class: "choices" },
      chip("Automatic", L.sidebarPx === null, () => this.a.setLayout({ sidebarPx: null })),
      range,
      h("span", { class: "value" }, `${L.sidebarPx ?? auto} px`));
    // The value beside the slider follows the drag; the page keeps the width when the drag ends.
    range.addEventListener("input", () => { this.sliding = true; width.lastElementChild!.textContent = `${range.value} px`; this.root.style.setProperty("--sidebar-w", `${range.value}px`); });
    return h("div", { class: "layout" },
      h("p", { class: "hint" }, layoutNote(L, window.innerWidth)),
      h("div", { class: "label" }, "Sidebar from a window width of"), from,
      h("div", { class: "label" }, "Sidebar width"), width,
      h("div", { class: "lod" }, h("button", {
        type: "button", class: L.sidebarHidden ? "" : "chosen",
        onclick: () => this.a.setLayout({ sidebarHidden: !L.sidebarHidden }),
      }, L.sidebarHidden ? "Sidebar hidden beside an open thread" : "Sidebar beside an open thread",
      h("small", {}, "The ◧ button and ctrl+\\ hide and show it. With no thread open, the sidebar always shows."))));
  }

  /**
   * How much of a transcript this device paints before the reader taps (#149).
   *
   * A preference of the device and not of the machine, so it sits above the
   * machines rather than on one of their cards: the phone reads at `compact`
   * while the laptop that runs the same thread reads at `full`.
   */
  private lodPanel(s: State): HTMLElement {
    const panel = h("div", { class: "lod" });
    for (const l of LOD_ORDER) {
      panel.append(h("button", {
        type: "button",
        class: l === s.lod ? "chosen" : "",
        onclick: () => this.a.setLod(l),
      }, LOD_LABEL[l].label, h("small", {}, LOD_LABEL[l].hint)));
    }
    return panel;
  }

  /**
   * One machine on the settings page: what it runs, where it listens, and
   * the two things a person at a desk does from the control panel — update
   * it from git, and restart it. Both interrupt the turns it runs, so both
   * ask first.
   */
  private machineCard(s: State, m: MachineSlot): HTMLElement {
    const connected = m.conn === "connected";
    const bind = m.info?.settings?.bind;
    const web = m.info?.settings?.webEnabled ? "web server on" : "web server off";
    const progress = updateLabel(m.update);
    return h("div", { class: `machine-card conn-${m.conn}`, "data-machine": m.key },
      h("div", { class: "head" },
        h("span", { class: "name" }, m.name),
        // "peer" and not "fleet": this says the primary named the machine,
        // which is `machine.peers` and has nothing to do with the fleet the
        // machine is in. The word is the fleet's now.
        h("span", { class: "kind" }, m.primary ? "this page" : "peer"),
        fleetsOf(s).length > 1 ? h("span", { class: "kind" }, machineFleet(m)) : null,
        h("span", { class: `conn` }, m.conn),
        // The defaults every new thread on this machine inherits (#117).
        h("button", { class: "opts", type: "button", "aria-label": `Settings for ${m.name}`, disabled: !connected, onclick: () => this.a.openSheet({ kind: "machine", machine: m.key }) }, "⋮"),
      ),
      h("div", { class: "meta" }, m.info ? `${m.info.os}/${m.info.arch} · build ${m.info.daemonVersion} · ${web}` : m.connError ?? m.key),
      progress ? h("div", { class: `progress ${m.update?.state ?? ""}` }, progress) : null,
      bind !== undefined ? h("div", { class: "bind" },
        h("span", { class: "label" }, "Reachable on"),
        ...(["tailnet", "all", "loopback"] as const).map((b) => h("button", { type: "button", class: b === bind ? "chosen" : "", disabled: !connected, onclick: () => this.a.setBind(m.key, b) }, bindLabel(b))),
        ["tailnet", "all", "loopback"].includes(bind) ? null : h("small", {}, `now: ${bind}`),
      ) : null,
      h("div", { class: "buttons" },
        h("button", { type: "button", disabled: !connected, onclick: () => this.a.updateMachine(m.key) }, "Update and restart"),
        h("button", { type: "button", disabled: !connected, onclick: () => this.a.restartMachine(m.key) }, "Restart"),
      ),
    );
  }

  /**
   * A thread row slides left under a finger to show the button beneath it.
   *
   * The browser keeps vertical scrolling for itself (`touch-action: pan-y`),
   * so a drag reaches here only when it is more sideways than up. A tap on
   * a row that is slid open closes it; a tap anywhere else closes whatever
   * is open. The list is rebuilt on every paint, so which row is open lives
   * on the renderer, not on the element.
   */
  private threadRow(ref: ThreadRef, showMachine: boolean): HTMLElement {
    const t = ref.thread;
    const key = `${ref.machine}:${t.id}`;
    const tone = threadTone(t);
    const open = isOpenThread(this.last, ref.machine, t.id);
    const front = h("div", { class: `thread-row tone-${tone}${open ? " open" : ""}`, "data-key": key, onclick: () => {
      if (this.suppressClick) { this.suppressClick = false; return; }
      if (this.swiped) { this.closeSwipe(); return; }
      this.a.openThread(ref.machine, t.id);
    } },
      h("span", { class: "dot" }),
      h("div", { class: "text" },
        h("div", { class: "title" }, t.pinnedAt ? "★ " : "", t.title),
        h("div", { class: "sub" }, showMachine ? `${ref.machineName} · ` : "", threadStatusLabel(t), t.branch ? ` · ${t.branch}` : "", this.refChips(ref.machine, t, false)),
      ),
      h("span", { class: "when" }, relTime(t.lastMessageAt ?? t.updatedAt)),
    );
    const wrap = h("div", { class: `swipe${this.swiped === key ? " open" : ""}` },
      h("button", { class: "archive", type: "button", onclick: () => { this.swiped = null; this.a.archiveThread(ref.machine, t.id); } }, "Archive"),
      front,
    );
    this.attachSwipe(wrap, front, key, () => this.a.openSheet({ kind: "thread", machine: ref.machine, threadId: t.id }));
    return wrap;
  }

  // ---- the settings sheet (#117) ---------------------------------------

  /**
   * The sheet at the foot of the page: a list of settings, or the choices of
   * one of them. It is rebuilt only when what it says changes, because a paint
   * runs on every frame of a running turn and a panel rebuilt under a finger
   * loses the tap that was on its way.
   */
  private paintSheet(s: State) {
    const sh = s.sheet;
    this.sheet.classList.toggle("hidden", !sh);
    if (!sh) {
      if (this.shownSheet === null) return;
      // The class goes with the content, so the next open animates again.
      clear(this.sheetPanel);
      this.sheetPanel.classList.remove("opening");
      this.shownSheet = null;
      return;
    }
    const key = sheetKey(s, sh);
    if (key === this.shownSheet) return;
    const fresh = this.shownSheet === null;
    this.shownSheet = key;
    clear(this.sheetPanel);
    this.sheetPanel.append(h("div", { class: "sheet-head" },
      sh.page ? h("button", { class: "back", type: "button", "aria-label": "Back", onclick: () => this.a.sheetPage("") }, "‹") : null,
      h("span", { class: "title" }, sheetTitle(s, sh)),
      h("button", { class: "close", type: "button", "aria-label": "Close", onclick: () => this.a.closeSheet() }, "✕"),
    ));
    const note = sheetNote(s, sh);
    if (note) this.sheetPanel.append(h("p", { class: "sheet-note" }, note));
    if (sh.page) {
      for (const c of sheetChoices(s, sh)) {
        this.sheetPanel.append(h("button", { class: `sheet-row${c.current ? " current" : ""}`, type: "button", onclick: () => this.a.sheetChoose(c.id) },
          h("span", { class: "text" }, h("span", { class: "label" }, c.label), c.hint ? h("span", { class: "hint" }, c.hint) : null),
          h("span", { class: "tick" }, c.current ? "✓" : ""),
        ));
      }
    } else {
      for (const r of sheetRows(s, sh)) {
        this.sheetPanel.append(h("button", { class: `sheet-row${r.tone ? ` ${r.tone}` : ""}`, type: "button", onclick: () => (r.choices ? this.a.sheetPage(r.id) : this.a.sheetAct(r.id)) },
          h("span", { class: "text" }, h("span", { class: "label" }, r.label)),
          r.value ? h("span", { class: "value" }, r.value) : null,
          r.choices ? h("span", { class: "chevron" }, "›") : null,
        ));
      }
    }
    // A sheet that has just opened slides up from the foot. A page inside it
    // does not: the panel is already there and only its rows changed.
    this.sheetPanel.classList.toggle("opening", fresh);
  }

  /**
   * The issue a thread took and the pull request it opened (#108). On the
   * header of the open thread each chip is a button that opens the item. In
   * the list it is text: the whole row is one target there, and a thumb that
   * meant the row used to hit the chip (#115). A hold on the row opens the
   * sheet instead, and the sheet names each item in full.
   */
  private refChips(machine: string, t: Thread, interactive: boolean): HTMLElement | null {
    const refs = threadRefs(t);
    if (refs.length === 0) return null;
    if (!interactive) return h("span", { class: "refs" }, ...refs.map((r) => h("span", { class: `ref ${r.kind}` }, r.label)));
    return h("span", { class: "refs" }, ...refs.map((r) => h("button", { type: "button", class: `ref ${r.kind}`, onclick: (ev) => { ev.stopPropagation(); this.a.openItem(machine, t.projectId, r.number); } }, r.label)));
  }

  /**
   * The gestures on one thread row: a drag left reveals the archive button,
   * and a finger that rests calls `hold`. Every row holds, so a slow tap
   * never opens a thread on one row and a sheet on the next.
   */
  private attachSwipe(wrap: HTMLElement, front: HTMLElement, key: string, hold: () => void) {
    let startX = 0, startY = 0, base = 0, offset = 0;
    let pointer: number | null = null;
    /** Null until the drag has said which way it goes. */
    let sideways: boolean | null = null;
    /** The timer that runs while a finger rests on the row. */
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    /** The hold fired, so the tap that ends it must not open the thread. */
    let held = false;
    const dropHold = () => { if (holdTimer !== null) { clearTimeout(holdTimer); holdTimer = null; } };
    const place = (x: number) => { front.style.transform = x ? `translateX(${x}px)` : ""; };
    front.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      pointer = ev.pointerId; startX = ev.clientX; startY = ev.clientY; sideways = null;
      base = wrap.classList.contains("open") ? -SWIPE_REVEAL : 0; offset = base;
      held = false;
      dropHold();
      holdTimer = setTimeout(() => {
        holdTimer = null;
        held = true;
        // The drag is over: a finger that now moves must not slide the row.
        pointer = null;
        // A row that a paint took off the page never saw its `pointerup`, so
        // this timer outlived the press. It is not a hold (#342).
        if (!front.isConnected) return;
        navigator.vibrate?.(8);
        hold();
      }, HOLD_MS);
    });
    front.addEventListener("pointermove", (ev) => {
      if (ev.pointerId !== pointer) return;
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      if (sideways === null) {
        if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return;
        // The finger moved, so this is a drag or a scroll, and not a hold.
        dropHold();
        sideways = Math.abs(dx) > Math.abs(dy);
        if (!sideways) { pointer = null; return; }
        front.setPointerCapture(ev.pointerId);
        front.classList.add("dragging");
        if (this.swiped && this.swiped !== key) this.closeSwipe();
      }
      offset = Math.max(-SWIPE_REVEAL, Math.min(0, base + dx));
      place(offset);
    });
    const end = (ev: PointerEvent) => {
      dropHold();
      // The click after a hold would open the thread the finger only held.
      if (held) { held = false; this.suppressClick = true; setTimeout(() => { this.suppressClick = false; }, 0); return; }
      if (ev.pointerId !== pointer) return;
      pointer = null;
      if (!sideways) return;
      front.classList.remove("dragging");
      place(0);
      const open = offset < -SWIPE_COMMIT;
      wrap.classList.toggle("open", open);
      this.swiped = open ? key : null;
      // The click after a drag would open the thread the finger only slid.
      this.suppressClick = true;
      setTimeout(() => { this.suppressClick = false; }, 0);
    };
    front.addEventListener("pointerup", end);
    front.addEventListener("pointercancel", end);
    // A right click on a desktop, and the browser's own hold on a phone.
    front.addEventListener("contextmenu", (ev) => { ev.preventDefault(); dropHold(); held = true; hold(); });
  }

  /** Slide the open row back, without a paint. */
  private closeSwipe() {
    this.swiped = null;
    for (const el of this.list.querySelectorAll(".swipe.open")) el.classList.remove("open");
  }

  private paintThread(s: State, v: View) {
    const t = v.thread;
    clear(this.header);
    this.header.append(
      h("button", { class: "back", type: "button", "aria-label": "Back", onclick: () => this.a.back() }, "‹"),
      this.sidebarToggle(s),
      h("div", { class: "text" },
        h("div", { class: "title" }, t?.title ?? "…"),
        h("div", { class: `sub tone-${t ? threadTone(t) : "idle"}` }, s.machines.size > 1 ? `${s.machines.get(v.machine)?.name ?? ""} · ` : "", v.loading ? "loading…" : v.error ? v.error : t ? threadStatusLabel(t) : "", t ? this.refChips(v.machine, t, true) : null),
      ),
      // The settings of this conversation (#117): the model it runs, the mode
      // it runs in, and the two things a reader does to a conversation itself.
      h("button", { class: "opts", type: "button", "aria-label": "Conversation settings", disabled: !t, onclick: () => this.a.openSheet({ kind: "thread", machine: v.machine, threadId: v.threadId }) }, "⋮"),
      // The wide layout keeps the list on the screen, so it closes the thread
      // rather than go back to the list (#342). `app.css` shows one of the two.
      h("button", { class: "close-pane", type: "button", "aria-label": "Close the thread", onclick: () => this.a.closeThread() }, "✕"),
    );
    this.refScope = () => (t ? { machine: v.machine, projectId: t.projectId } : null);
    this.markdown.references = viewReferences(s, v);
    this.actions = viewActions(s, v);
    this.actionScope = () => ({ machine: v.machine, threadId: v.threadId });
    const busy = t ? threadIsBusy(t) : false;
    this.stopBtn.classList.toggle("hidden", !busy || (t?.pendingApprovals ?? 0) > 0);
    this.composer.placeholder = busy ? "Message (queues behind the turn)" : "Message";

    const key = `${v.machine}:${v.threadId}`;
    const switched = this.shownThread !== key;
    if (switched) {
      this.shownThread = key;
      this.rows.clear();
      clear(this.timeline);
      this.atBottom = true;
      this.composer.value = s.drafts.get(key) ?? "";
      this.shownRev = s.draftRev;
      this.menuClosedFor = null;
      this.shownAttach = null;
      this.grow();
    }
    this.paintOutbox(s, v, key);
    this.paintAttachStrip(s, v.machine, v.threadId);
    this.fileSrc = (threadId, path) => threadFileSrc(s.machines.get(v.machine), threadId, path);
    // A draft kept from before may be a command name, and the list may have changed.
    if (switched || this.commands !== v.commands) { this.commands = v.commands; this.paintMenu(); }
    // Keyed rows: only a row whose signature changed is rebuilt. The fold
    // that decides which rows there are is `@covey/client`'s, the same one
    // the TUI lays out, so a chain starts and ends in the same place (#149).
    const items = orderedItems(v);
    const seen = new Set<string>();
    let cursor: Node | null = this.timeline.firstChild;
    for (const tr of viewRows(s, v)) {
      seen.add(tr.key);
      const sig = rowSignature(tr) + (this.markdown.references?.length ? "|" + JSON.stringify(this.markdown.references) : "") + (this.actions.size ? "|" + [...this.actions.keys()].join(",") : "");
      let row = this.rows.get(tr.key);
      if (!row || row.sig !== sig) {
        const el = this.renderRow(tr);
        if (row) {
          // The replacement takes the old node's place, so the walk follows it
          // there. Without this the cursor holds a node that is no longer in
          // the timeline, and the `insertBefore` below throws against it —
          // which is the whole rest of the paint, the scroll to the bottom
          // included, while a reply streams into the last row.
          if (cursor === row.el) cursor = el;
          row.el.replaceWith(el);
        } else this.timeline.insertBefore(el, cursor);
        row = { sig, el };
        this.rows.set(tr.key, row);
      }
      if (row.el !== cursor) this.timeline.insertBefore(row.el, cursor);
      else cursor = cursor.nextSibling;
    }
    for (const [key, row] of this.rows) if (!seen.has(key)) { row.el.remove(); this.rows.delete(key); }
    // A turn that runs with nothing streaming yet shows that it runs.
    const last = items[items.length - 1];
    const streaming = last && (last.kind === "assistant" || last.kind === "thinking") && last.streaming;
    const showActivity = !!t && t.latestTurn?.state === "running" && !streaming && t.pendingApprovals === 0;
    this.activity.remove();
    if (showActivity) this.timeline.append(this.activity);
    if (this.atBottom) this.timeline.scrollTop = this.timeline.scrollHeight;
  }

  /**
   * One row of the fold, as an element (#149).
   *
   * A chain and a run of messages are `<details>` like a tool call, so the
   * browser owns the open state of the element and a tap needs no listener —
   * but the level of detail owns what `open` starts as, so each one reports a
   * change back to the state and the next paint agrees with the finger.
   */
  private renderRow(row: TimelineRow): HTMLElement {
    if (row.kind === "chain") return this.foldRow(row.key, row.open, chainSummary(row), row.items);
    if (row.kind === "said") {
      // Shut, the row says what it holds; open, the messages say it themselves.
      // `noteFold`'s rule: the lead and the rest together are the text, so
      // nothing is painted twice. The count names what is hidden, and an open
      // row hides nothing.
      const more = row.items.length - 1;
      const label = row.open ? "said" : more > 0 ? `${row.lead}  +${more} more` : row.lead;
      return this.foldRow(row.key, row.open, [h("span", { class: "summary" }, label)], row.items);
    }
    const el = renderItem(row.item, this.a, this.markdown, this.actions, this.fileSrc);
    if (row.item.kind === "tool" || row.item.kind === "thinking") {
      // `renderItem` builds a `<details>` that starts shut; the level decides.
      (el as HTMLDetailsElement).open = row.open;
      el.addEventListener("toggle", () => this.a.toggleRow(row.key));
    }
    // A note's `<details>` is inside the row rather than being it, because the
    // files hang off the row and a picture never folds. A short note has none.
    if (row.item.kind === "note") {
      const words = el.querySelector("details.note-words") as HTMLDetailsElement | null;
      if (words) {
        words.open = row.open;
        words.addEventListener("toggle", () => this.a.toggleRow(row.key));
      }
    }
    if (row.live) el.classList.add("live");
    return el;
  }

  /** A `<details>` whose head is `head` and whose body is the items it hides. */
  private foldRow(key: string, open: boolean, head: Child[], items: TimelineItem[]): HTMLElement {
    const body = h("div", { class: "body" });
    for (const it of items) body.append(renderItem(it, this.a, this.markdown, this.actions, this.fileSrc));
    const el = h("details", { class: "chain" }, h("summary", {}, ...head), body) as HTMLDetailsElement;
    el.open = open;
    el.addEventListener("toggle", () => this.a.toggleRow(key));
    return el;
  }

  // ---- one issue or pull request (#108) --------------------------------

  /**
   * The item screen. The header and the bar are cheap and rebuilt on every
   * paint, so a button follows `busy`. The body is rebuilt only when the
   * item the daemon answered with changed, so a paint for a thread event
   * elsewhere does not move the reader's scroll.
   */
  private paintItem(s: State, iv: ItemView) {
    const item = iv.item;
    const key = `${iv.machine}:${iv.projectId}:${iv.number}`;
    this.refScope = () => ({ machine: iv.machine, projectId: iv.projectId });
    this.markdown.references = projectForms(s, iv.machine, iv.projectId);
    clear(this.itemHeader);
    const label = item ? itemStateLabel(item) : null;
    this.itemHeader.append(
      h("button", { class: "back", type: "button", "aria-label": "Back", onclick: () => this.a.back() }, "‹"),
      this.sidebarToggle(s),
      h("div", { class: "text" },
        h("div", { class: "title" }, item ? `#${item.number} ${item.title}` : `#${iv.number}`),
        h("div", { class: "sub" },
          item ? h("span", { class: `chip ${label}` }, label!) : null,
          item ? ` ${item.kind === "pull" ? "pull request" : "issue"}` : iv.loading ? "loading…" : "",
          item?.author ? ` · by ${item.author}` : "",
          item?.createdAt ? ` · ${relTime(item.createdAt)}` : "",
          s.machines.size > 1 ? ` · ${s.machines.get(iv.machine)?.name ?? ""}` : "",
        ),
      ),
      h("button", { class: "refresh", type: "button", "aria-label": "Refresh", disabled: iv.loading || iv.busy, onclick: () => this.a.refreshItem() }, "↻"),
    );
    const shown = this.shownItem;
    // An act that went through empties the box; one that failed keeps the
    // text, so the reader can try again. The state says which.
    if (this.itemWasBusy && !iv.busy) this.itemDraft.value = iv.draft;
    this.itemWasBusy = iv.busy;
    if (!shown || shown.key !== key || shown.item !== item || shown.error !== iv.error || shown.loading !== iv.loading) {
      this.shownItem = { key, item, error: iv.error, loading: iv.loading };
      clear(this.itemBody);
      if (shown?.key !== key) { this.itemBody.scrollTop = 0; this.itemDraft.value = iv.draft; }
      if (iv.error) this.itemBody.append(h("div", { class: "note error" }, iv.error));
      if (item) this.itemBody.append(...this.itemSections(s, iv, item));
      else if (iv.loading) this.itemBody.append(h("div", { class: "activity" }, h("span", { class: "spinner" }), " reading…"));
    }
    clear(this.itemBar);
    if (!item) return;
    const busy = iv.busy || iv.loading;
    const acts = itemActions(item);
    const buttons = h("div", { class: "buttons" });
    for (const act of acts) {
      const isMerge = act.action.kind === "merge";
      buttons.append(h("button", { type: "button", class: act.tone, disabled: busy, onclick: () => this.act(s, iv, item, act) }, act.label));
      if (isMerge) {
        const sel = h("select", { "aria-label": "Merge method", disabled: busy });
        for (const m of ["merge", "squash", "rebase"] as const) sel.append(h("option", { value: m, selected: m === this.mergeMethod }, m));
        sel.addEventListener("change", () => { this.mergeMethod = sel.value as MergeMethod; });
        buttons.append(sel);
      }
    }
    this.itemBar.append(
      this.itemDraft,
      buttons,
      h("div", { class: "who" }, iv.busy ? "working…" : item.viewer ? `as ${item.viewer}` : "gh is not logged in on that machine", " · ", h("a", { href: item.url, target: "_blank", rel: "noreferrer" }, "open on GitHub")),
    );
    this.itemDraft.disabled = busy;
  }

  /** One act from the bar. A merge and a close ask first; the rest are a review or a comment, which GitHub keeps and shows. */
  private act(s: State, iv: ItemView, item: GitHubItem, act: ReturnType<typeof itemActions>[number]) {
    const body = this.itemDraft.value.trim();
    if (act.needsBody && !body) { this.itemDraft.focus(); this.itemDraft.placeholder = act.action.kind === "comment" ? "A comment needs text" : "Say what should change"; return; }
    let action: GitHubAction = act.action;
    if (action.kind === "review") action = { ...action, body: body || undefined };
    if (action.kind === "comment") action = { kind: "comment", body };
    if (action.kind === "merge") {
      const holder = holderOf(s, iv.machine, iv.projectId, iv.number);
      const running = holder && threadIsBusy(holder) ? ` The thread "${holder.title}" is still working on it and may push more.` : "";
      if (item.kind === "pull" && !confirm(`Merge #${item.number} into ${item.baseRefName} (${this.mergeMethod})?${running}`)) return;
      action = { kind: "merge", method: this.mergeMethod };
    }
    if (action.kind === "close" && !confirm(`Close #${item.number}?`)) return;
    this.a.actItem(action);
  }

  /** The body of the item screen, top to bottom. */
  private itemSections(s: State, iv: ItemView, item: GitHubItem): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (item.kind === "pull") {
      const checks = checksLabel(item);
      const decision = item.reviewDecision === "APPROVED" ? "approved" : item.reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : item.reviewDecision === "REVIEW_REQUIRED" ? "review required" : "";
      out.push(h("div", { class: "meta" },
        h("code", {}, item.headRefName), " → ", h("code", {}, item.baseRefName),
        h("span", { class: "adds" }, `+${item.additions}`), h("span", { class: "dels" }, `−${item.deletions}`),
        `${item.files.length} file${item.files.length === 1 ? "" : "s"}`,
        item.mergeable === "CONFLICTING" ? h("span", { class: "chip closed" }, "conflicts") : null,
        decision ? h("span", { class: `chip ${item.reviewDecision === "APPROVED" ? "open" : "closed"}` }, decision) : null,
      ));
      const box = h("div", { class: "checks" }, h("div", { class: `row head ${checks.state}` }, h("span", { class: `dot ${checks.state}` }), checks.text));
      for (const c of item.checks) {
        box.append(h("div", { class: "row" }, h("span", { class: `dot ${c.state}` }), c.url ? h("a", { href: c.url, target: "_blank", rel: "noreferrer" }, c.name) : c.name, c.workflow ? h("small", {}, ` ${c.workflow}`) : null));
      }
      out.push(box);
    }
    if (item.labels.length) out.push(h("div", { class: "meta" }, ...item.labels.map((l) => h("span", { class: "chip" }, l))));
    const body = h("div", { class: "markdown" });
    body.innerHTML = item.body.trim() ? markdownToHtml(item.body, this.markdown) : "<p class=\"empty-body\">no description</p>";
    out.push(body);
    const holder = holderOf(s, iv.machine, iv.projectId, iv.number);
    if (holder) {
      out.push(h("div", { class: "holder", onclick: () => this.a.openThread(iv.machine, holder.id) },
        h("span", { class: `dot tone-${threadTone(holder)}` }), h("span", { class: "title" }, holder.title), h("span", { class: "sub" }, ` · ${threadStatusLabel(holder)}`),
        holder.watch?.state === "watching" ? h("span", { class: "sub" }, ` · covey ${holder.watch.merge === "auto" ? "merges when green" : "watches; a person merges"}`) : null,
      ));
    }
    if (item.kind === "pull" && item.reviews.length) {
      out.push(h("h3", {}, "Reviews"));
      for (const r of item.reviews) {
        const word = r.state === "APPROVED" ? "approved" : r.state === "CHANGES_REQUESTED" ? "requested changes" : r.state === "DISMISSED" ? "dismissed" : "commented";
        const entry = h("div", { class: `entry review ${r.state.toLowerCase()}` }, h("div", { class: "who" }, h("b", {}, r.author), ` ${word}`, r.submittedAt ? ` · ${relTime(r.submittedAt)}` : ""));
        if (r.body.trim()) { const md = h("div", { class: "markdown" }); md.innerHTML = markdownToHtml(r.body, this.markdown); entry.append(md); }
        out.push(entry);
      }
    }
    if (item.comments.length) {
      out.push(h("h3", {}, "Comments"));
      for (const c of item.comments) {
        const md = h("div", { class: "markdown" });
        md.innerHTML = markdownToHtml(c.body, this.markdown);
        out.push(h("div", { class: "entry" }, h("div", { class: "who" }, h("b", {}, c.author), c.createdAt ? ` · ${relTime(c.createdAt)}` : ""), md));
      }
    }
    return out;
  }
}

/** The thread is the one in the main pane of the wide layout. */
function isOpenThread(s: State | null, machine: string, threadId: string): boolean {
  return !!s?.wide && s.view?.machine === machine && s.view.threadId === threadId;
}

/** Plain text with each `#N` as an anchor the surface's click listener takes (#108), and each `!N` as an address (#282). */
function refNodes(text: string, forms: readonly LinkForm[]): Child[] {
  const refs = findRefs(text, forms);
  if (refs.length === 0) return [text];
  const out: Child[] = [];
  let at = 0;
  for (const r of refs) {
    if (r.start > at) out.push(text.slice(at, r.start));
    out.push(r.forge === "issue"
      ? h("a", { class: "ref", href: "#", "data-number": String(r.number) }, r.text)
      : h("a", { class: "reference", href: r.url, target: "_blank", rel: "noreferrer" }, r.text));
    at = r.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** `machine:thread` back into its two parts. The machine is a URL, so split at the last colon. */
function splitKey(key: string): [string, string] {
  const i = key.lastIndexOf(":");
  return [key.slice(0, i), key.slice(i + 1)];
}

/**
 * A message the reader sent that the daemon has not put in the transcript
 * yet. It looks like the message it will be, with one quiet mark under it
 * while it goes. A failed one says so, and a click sends it again; "Edit"
 * puts it back in the composer.
 */
function localMessage(item: LocalUserItem, a: Actions): HTMLElement {
  const turnId = item.turnId!;
  const failed = item.local === "failed" || item.local === "waiting";
  const mark = localItemMark(item, "Click");
  return h("div", { class: `msg user local ${item.local}` },
    h("div", { class: "body" }, item.text),
    mark === null ? null : failed
      ? h("span", { class: "tag local-mark" },
        item.local === "failed" ? h("button", { type: "button", class: "link", onclick: () => a.retrySend(turnId) }, mark) : mark,
        " · ",
        h("button", { type: "button", class: "link", onclick: () => a.editSend(turnId) }, "Edit"))
      : h("span", { class: "tag local-mark" }, mark));
}

function renderItem(item: TimelineItem, a: Actions, markdown: { media: (url: string) => string; references?: LinkForm[] }, actions: ReadonlyMap<string, LiveAction>, fileSrc: (threadId: string, path: string) => string): HTMLElement {
  switch (item.kind) {
    case "user": {
      // A `covey ask:` or `covey check-in:` turn is the supervisor's input, not a question for the
      // reader (#331): one folded covey line that opens on a tap.
      const own = supervisorTurn(item);
      if (own) return h("details", { class: "note info ask-turn" }, h("summary", {}, h("b", {}, own.name), ` · ${own.lead}`), h("div", { class: "body" }, item.text));
      if (isLocalItem(item)) return localMessage(item, a);
      return h("div", { class: `msg user${item.queued ? " queued" : ""}` },
        h("div", { class: "body" }, ...refNodes(item.text, markdown.references ?? [])),
        userAttachments(item, fileSrc),
        item.queued ? h("span", { class: "tag" }, "queued") : null);
    }
    case "assistant": {
      const el = h("div", { class: `msg assistant${item.streaming ? " streaming" : ""}` });
      el.innerHTML = markdownToHtml(item.text, { ...markdown, actions });
      return el;
    }
    case "thinking":
      return h("details", { class: "thinking" }, h("summary", {}, item.streaming ? "thinking…" : "thinking"), h("div", { class: "body" }, item.text));
    case "tool":
      return toolRow(item);
    case "approval":
      return approvalCard(item, a);
    case "question":
      return questionCard(item, a);
    case "note": {
      // A note covey wrote, and — since #160 — the files an agent asked covey
      // to show. Either may be missing: `covey show shot.png` with no words
      // of its own is a picture and nothing else.
      //
      // The words fold when there are more of them than one row holds, and
      // the picture never does: a reader scrolling a phone came here to look
      // at it, not to read the message again.
      const el = h("div", { class: `note ${item.tone}` });
      if (item.text) {
        const { lead, rest } = noteFold(item.text);
        el.append(rest
          ? h("details", { class: "note-words" }, h("summary", {}, ...refNodes(lead, markdown.references ?? [])), h("div", { class: "body" }, ...refNodes(rest, markdown.references ?? [])))
          : h("div", { class: "note-words" }, ...refNodes(lead, markdown.references ?? [])));
      }
      const files = attachedEl(item.threadId, item.files ?? [], fileSrc);
      if (files) el.append(files);
      return el;
    }
    case "error":
      return h("div", { class: "note error" }, item.text);
    case "shell":
      return shellBlock(item, a);
  }
}

/**
 * A `!` command, as a block on the darker ground a terminal has. The page
 * shows what it printed. A command that takes the panel shows its screen in
 * place of the transcript (`RunPanel`), so its block here is what a reader
 * who put that screen away taps to bring it back.
 */
function shellBlock(item: ShellRunItem, a: Actions): HTMLElement {
  const lead = item.cutLines ? `… ${item.cutLines} earlier lines\n` : "";
  const live = item.status === "running" && item.panel && item.terminalId;
  return h("div", { class: "shell-run" },
    h("pre", {}, h("span", { class: "cmd" }, `$ ${item.command}`), item.output ? `\n${lead}${item.output}` : ""),
    h("div", { class: `shell-end${shellFailed(item) ? " bad" : ""}` }, shellStatus(item),
      live ? h("button", { type: "button", class: "shell-open", onclick: () => a.showRun(item.terminalId!) }, "Show the screen") : null));
}

/**
 * What was attached to a message, under it (#135).
 *
 * The timeline item carries a name and the daemon's path and nothing else —
 * the bytes were stripped when the daemon wrote them into the thread's file
 * store — so each one loads through `/file` on the machine that holds the
 * thread. That route, and not a copy the page keeps, because it survives a
 * reload and it works for a file somebody dropped from another client.
 *
 * An image shows, a video plays, and anything else is a name that opens.
 */
function userAttachments(item: UserMessageItem, fileSrc: (threadId: string, path: string) => string): HTMLElement | null {
  return attachedEl(item.threadId, item.attachments ?? [], fileSrc);
}

/** The block of media itself, shared by a message's drops and by `covey show`. */
function attachedEl(threadId: string, atts: Attachment[], fileSrc: (threadId: string, path: string) => string): HTMLElement | null {
  const rows = attachmentRows(atts);
  if (rows.length === 0) return null;
  const el = h("div", { class: "attached" });
  for (const r of rows) {
    const src = r.att.path ? fileSrc(threadId, r.att.path) : "";
    if (!src) { el.append(h("span", { class: "attach-file" }, r.label)); continue; }
    if (r.kind === "image") { el.append(h("img", { class: "media", src, alt: r.label, "data-full": src, loading: "lazy" })); continue; }
    if (r.kind === "video") { el.append(h("video", { class: "media", src, controls: true, playsinline: true, preload: "metadata" })); continue; }
    el.append(h("a", { class: "attach-file", href: src, target: "_blank", rel: "noreferrer" }, r.label));
  }
  return el;
}

/**
 * What a folded chain's head says.
 *
 * The sentence, and what a reader must not have to open the row to learn: how
 * many calls ran, how long they took, and whether any of them failed. A
 * sentence the daemon's model wrote reads plainly; one the page derived from
 * the calls is dimmer, so a reader can tell the two apart.
 */
function chainSummary(row: ChainRow): Child[] {
  const calls = row.items.filter((i) => i.kind === "tool").length;
  const out: Child[] = [
    h("span", { class: "glyph" }, ">_"),
    " ",
    h("span", { class: `summary${row.written ? "" : " derived"}` }, row.label),
    h("span", { class: "meta" }, `${calls} call${calls === 1 ? "" : "s"}`),
  ];
  if (row.durationMs != null) out.push(h("span", { class: "meta" }, `${(row.durationMs / 1000).toFixed(1)}s`));
  if (row.failed > 0) out.push(h("span", { class: "meta bad" }, `${row.failed} failed`));
  if (row.running > 0) out.push(h("span", { class: "meta busy" }, `${row.running} running`));
  return out;
}

function toolRow(item: ToolCallItem): HTMLElement {
  const bg = item.background;
  const status = bg ? `bg-${bg.state}` : item.status;
  const meta = bg ? (bg.state === "running" ? "in the background" : bg.summary ?? bg.state) : item.durationMs != null ? `${(item.durationMs / 1000).toFixed(1)}s` : "";
  const out = item.output ?? "";
  return h("details", { class: `tool ${status}` },
    h("summary", {}, h("span", { class: "glyph" }, ">_"), " ", h("span", { class: "summary" }, item.summary || item.toolName), meta ? h("span", { class: "meta" }, meta) : null),
    h("pre", { class: "input" }, shortJson(item.input)),
    out ? h("pre", { class: "output" }, out.length > 4000 ? `${out.slice(0, 4000)}\n… (${out.length - 4000} more)` : out) : null,
  );
}

function approvalCard(item: ApprovalItem, a: Actions): HTMLElement {
  const pending = item.status === "pending";
  // A question covey asks itself is one line and yes or no (#331): the reader
  // heard why in the conversation, and the details fold under the line.
  const fold = approvalFold(item);
  if (fold) {
    return h("div", { class: `card approval covey-ask ${item.status}` },
      h("div", { class: "summary" }, pending ? fold.line : `${fold.line} · ${item.status}`),
      pending && askRouteLabel(item.route) ? h("div", { class: "route" }, askRouteLabel(item.route)!) : null,
      h("details", { class: "ask-details" }, h("summary", {}, "Details"), h("pre", { class: "input" }, fold.details)),
      pending ? h("div", { class: "buttons" },
        h("button", { type: "button", class: "primary", onclick: () => a.respondApproval(item, "allow", false) }, "Yes"),
        h("button", { type: "button", class: "danger", onclick: () => a.respondApproval(item, "deny", false) }, "No"),
      ) : null,
    );
  }
  return h("div", { class: `card approval ${item.status}` },
    h("div", { class: "card-title" }, pending ? "Allow?" : `${item.status}`),
    pending && askRouteLabel(item.route) ? h("div", { class: "route" }, askRouteLabel(item.route)!) : null,
    h("div", { class: "summary" }, item.summary || item.toolName),
    h("pre", { class: "input" }, shortJson(item.input)),
    pending ? h("div", { class: "buttons" },
      h("button", { type: "button", class: "primary", onclick: () => a.respondApproval(item, "allow", false) }, "Allow"),
      item.suggestions?.length ? h("button", { type: "button", onclick: () => a.respondApproval(item, "allow", true) }, "Always") : null,
      h("button", { type: "button", class: "danger", onclick: () => a.respondApproval(item, "deny", false) }, "Deny"),
    ) : null,
  );
}

function questionCard(item: QuestionItem, a: Actions): HTMLElement {
  const asks = questionAsks(item);
  const given = questionAnswers(item);
  const pending = item.status === "pending";
  const answers: string[] = asks.map((_, i) => given[i] ?? "");
  const card = h("div", { class: `card question ${item.status}` });
  if (pending && askRouteLabel(item.route)) card.append(h("div", { class: "route" }, askRouteLabel(item.route)!));
  asks.forEach((ask, i) => {
    const block = h("div", { class: "ask" });
    if (ask.header) block.append(h("span", { class: "chip" }, ask.header));
    block.append(h("div", { class: "prompt" }, ask.question));
    if (!pending) { block.append(h("div", { class: "answer" }, given[i] ?? "—")); card.append(block); return; }
    const opts = h("div", { class: "options" });
    for (const o of ask.options ?? []) {
      const b = h("button", { type: "button", onclick: () => {
        answers[i] = o.label;
        for (const x of opts.querySelectorAll("button")) x.classList.toggle("chosen", x === b);
        // One question with options answers on the tap. More than one waits for the send.
        if (asks.length === 1) a.respondQuestion(item, answers);
      } }, o.label, o.description ? h("small", {}, o.description) : null);
      opts.append(b);
    }
    const free = h("input", { type: "text", placeholder: ask.options ? "Or type an answer" : "Your answer" });
    free.addEventListener("input", () => { answers[i] = free.value; });
    free.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && answers.every(Boolean)) a.respondQuestion(item, answers); });
    block.append(opts, free);
    card.append(block);
  });
  if (pending && (asks.length > 1 || asks.every((x) => !x.options))) {
    card.append(h("div", { class: "buttons" }, h("button", { type: "button", class: "primary", onclick: () => { if (answers.every(Boolean)) a.respondQuestion(item, answers); } }, "Answer")));
  }
  return card;
}

function shortJson(v: unknown): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v, null, 1);
    return s.length > 1200 ? `${s.slice(0, 1200)}…` : s;
  } catch { return String(v); }
}
