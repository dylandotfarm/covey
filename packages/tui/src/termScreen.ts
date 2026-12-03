import xterm from "@xterm/headless";
import type { IBufferCell } from "@xterm/headless";
import type { Line, Span } from "./lines.js";
import { xterm256 } from "./ansi.js";

/**
 * The screen of a `!` command that took the panel: `claude`, `vim`, a
 * password prompt.
 *
 * `ansi.ts` is a scrolling log on purpose, and drops every cursor move. A
 * program that draws a screen *is* cursor moves, so this is a real emulator:
 * `@xterm/headless`, which is pure JavaScript, keeps the cells, and covey
 * paints them as rows of spans. It never writes to the reader's own terminal,
 * so nothing the program draws can move covey's screen.
 */
export class TermScreen {
  private term: InstanceType<typeof xterm.Terminal>;

  constructor(cols: number, rows: number) {
    this.term = new xterm.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  }

  get cols(): number { return this.term.cols; }
  get rows(): number { return this.term.rows; }

  /** Parse `data`; `done` runs once the screen holds it. */
  write(data: string, done?: () => void) { this.term.write(data, done); }

  resize(cols: number, rows: number) {
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  /**
   * The visible screen as rows of spans, with the cursor as one inverted
   * cell. A cell with a style of its own starts a span; a run of cells with
   * the same style is one span, because Ink pays per `<Text>`.
   */
  lines(): Line[] {
    const b = this.term.buffer.active;
    const out: Line[] = [];
    const cell = b.getNullCell();
    const cursorRow = b.cursorY;
    for (let y = 0; y < this.term.rows; y++) {
      const line = b.getLine(b.viewportY + y);
      const spans: Span[] = [];
      let cur: Span | null = null;
      for (let x = 0; x < this.term.cols; x++) {
        if (!line?.getCell(x, cell)) break;
        // The second half of a wide character has no text of its own.
        if (cell.getWidth() === 0) continue;
        const style = styleOf(cell);
        if (y === cursorRow && x === b.cursorX) style.inverse = !style.inverse;
        const text = cell.getChars() || " ";
        if (cur && sameStyle(cur, style)) cur.text += text;
        else { cur = { text, ...style }; spans.push(cur); }
      }
      out.push(trimBlankTail(spans));
    }
    return out;
  }
}

type Style = Omit<Span, "text">;

function styleOf(c: IBufferCell): Style {
  const s: Style = {};
  const fg = colorOf(c.isFgDefault(), c.isFgPalette(), c.isFgRGB(), c.getFgColor());
  const bg = colorOf(c.isBgDefault(), c.isBgPalette(), c.isBgRGB(), c.getBgColor());
  if (fg) s.color = fg;
  if (bg) s.bg = bg;
  if (c.isBold()) s.bold = true;
  if (c.isDim()) s.dim = true;
  if (c.isItalic()) s.italic = true;
  if (c.isInverse()) s.inverse = true;
  return s;
}

function colorOf(isDefault: boolean, palette: boolean, rgb: boolean, value: number): string | undefined {
  if (isDefault) return undefined;
  if (palette) return xterm256(value);
  if (rgb) return `#${value.toString(16).padStart(6, "0")}`;
  return undefined;
}

function sameStyle(a: Style, b: Style): boolean {
  return a.color === b.color && a.bg === b.bg && !!a.bold === !!b.bold && !!a.dim === !!b.dim
    && !!a.italic === !!b.italic && !!a.inverse === !!b.inverse;
}

/** Spaces at the end of a row with no style are not painted, so a narrow pane wraps nothing. */
function trimBlankTail(spans: Span[]): Line {
  while (spans.length) {
    const last = spans[spans.length - 1]!;
    if (last.bg || last.inverse) break;
    const t = last.text.replace(/ +$/, "");
    if (t) { last.text = t; break; }
    spans.pop();
  }
  return spans;
}

/**
 * The bytes a terminal sends for one key, as Ink reported it.
 *
 * Ink has already parsed the reader's keyboard into names, so the program
 * gets them back the way an xterm writes them. `input` is the text of the key
 * when it has one.
 */
export interface KeyLike {
  upArrow?: boolean; downArrow?: boolean; leftArrow?: boolean; rightArrow?: boolean;
  pageUp?: boolean; pageDown?: boolean; home?: boolean; end?: boolean;
  return?: boolean; escape?: boolean; tab?: boolean; backspace?: boolean; delete?: boolean;
  ctrl?: boolean; meta?: boolean; shift?: boolean;
}

export function keyBytes(input: string, key: KeyLike): string {
  const alt = key.meta ? "\x1b" : "";
  if (key.upArrow) return "\x1b[A";
  if (key.downArrow) return "\x1b[B";
  if (key.rightArrow) return "\x1b[C";
  if (key.leftArrow) return "\x1b[D";
  if (key.home) return "\x1b[H";
  if (key.end) return "\x1b[F";
  if (key.pageUp) return "\x1b[5~";
  if (key.pageDown) return "\x1b[6~";
  if (key.return) return alt + "\r";
  if (key.escape) return "\x1b";
  if (key.tab) return key.shift ? "\x1b[Z" : "\t";
  // Ink names the key that sends DEL `backspace` on some terminals and
  // `delete` on others; both are the key over the return key, which a
  // program reads as DEL. Forward delete has no name in Ink.
  if (key.backspace || key.delete) return alt + "\x7f";
  if (key.ctrl && input.length === 1) {
    const c = input.toLowerCase().charCodeAt(0);
    if (c >= 97 && c <= 122) return alt + String.fromCharCode(c - 96);
    if (input === "[") return "\x1b";
    if (input === "\\") return "\x1c";
    if (input === "]") return "\x1d";
    if (input === " " || input === "@") return "\x00";
  }
  return alt + input;
}
