/**
 * The screen of a `!` command, on the phone (#253).
 *
 * The page uses xterm.js, which needs a DOM. A `<Text>` is not a DOM, so the
 * phone keeps the screen the way the TUI does: `@xterm/headless`, pure
 * JavaScript and no native module, holds the cells, and the app paints them
 * as rows of styled runs in a monospace font. Pure, so node tests it.
 */
// First, so it runs before the library reads `navigator` as it loads.
import "./navigatorShim";
import { Terminal, type IBufferCell } from "@xterm/headless";

/** One run of cells with one style. */
export interface Run {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  inverse?: boolean;
}

export type Row = Run[];

/**
 * The sixteen colours of the terminal, as hex. A terminal emulator would let
 * the reader theme these; a `<Text>` needs a value, so these are xterm's own,
 * with blue lifted a little to read on the app's near-black ground.
 */
const SIXTEEN = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510", "#3b8eea", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543", "#5ca7f5", "#d670d6", "#29b8db", "#ffffff",
];

/** One of the 256 colours of the xterm palette, as hex. */
export function paletteColor(n: number): string | undefined {
  if (n < 0 || n > 255) return undefined;
  if (n < 16) return SIXTEEN[n];
  if (n < 232) {
    const i = n - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    return hex(steps[Math.floor(i / 36)]!, steps[Math.floor(i / 6) % 6]!, steps[i % 6]!);
  }
  const v = 8 + (n - 232) * 10;
  return hex(v, v, v);
}

function hex(r: number, g: number, b: number): string {
  const p = (x: number) => x.toString(16).padStart(2, "0");
  return `#${p(r)}${p(g)}${p(b)}`;
}

export class PhoneScreen {
  private term: Terminal;

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, scrollback: 500, allowProposedApi: true });
  }

  get cols(): number { return this.term.cols; }
  get rows(): number { return this.term.rows; }

  /** The program asked for bracketed paste, so a paste goes inside the markers. */
  get bracketed(): boolean { return this.term.modes.bracketedPasteMode; }

  /** Parse `data`; `done` runs once the screen holds it. */
  write(data: string, done?: () => void) { this.term.write(data, done); }

  resize(cols: number, rows: number) {
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  /** The visible screen as plain text, one string per row, for `terminalLinks`. */
  text(): string[] {
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < this.term.rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
    return out;
  }

  /**
   * The visible screen as rows of runs, with the cursor as one inverted cell
   * while the program shows it. Blank cells at the end of a row are left
   * out, so a row costs what it holds.
   */
  paint(): Row[] {
    const b = this.term.buffer.active;
    const cell = b.getNullCell();
    const out: Row[] = [];
    for (let y = 0; y < this.term.rows; y++) {
      const line = b.getLine(b.viewportY + y);
      const runs: Run[] = [];
      let cur: Run | null = null;
      for (let x = 0; x < this.term.cols; x++) {
        if (!line?.getCell(x, cell)) break;
        // The second half of a wide character has no text of its own.
        if (cell.getWidth() === 0) continue;
        const style = styleOf(cell);
        if (y === b.cursorY && x === b.cursorX && b.viewportY === b.baseY) style.inverse = !style.inverse;
        const text = cell.getChars() || " ";
        if (cur && same(cur, style)) cur.text += text;
        else { cur = { text, ...style }; runs.push(cur); }
      }
      out.push(trimTail(runs));
    }
    return out;
  }
}

function styleOf(c: IBufferCell): Omit<Run, "text"> {
  const s: Omit<Run, "text"> = {};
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
  if (palette) return paletteColor(value);
  if (rgb) return `#${value.toString(16).padStart(6, "0")}`;
  return undefined;
}

function same(a: Omit<Run, "text">, b: Omit<Run, "text">): boolean {
  return a.color === b.color && a.bg === b.bg && !!a.bold === !!b.bold && !!a.dim === !!b.dim
    && !!a.italic === !!b.italic && !!a.inverse === !!b.inverse;
}

function trimTail(runs: Run[]): Row {
  while (runs.length) {
    const last = runs[runs.length - 1]!;
    if (last.bg || last.inverse) break;
    const t = last.text.replace(/ +$/, "");
    if (t) { last.text = t; break; }
    runs.pop();
  }
  return runs;
}
