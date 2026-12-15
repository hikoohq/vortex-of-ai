/** Visible rows and the selected row after terminal cursor/erase updates. No frame history. */
export class WizardTerminal {
  private row = 0;
  private column = 0;
  private mode: "text" | "escape" | "csi" | "osc" | "osc-end" | "ss3" = "text";
  private control = "";
  private inverse = false;
  private cells: Array<Array<{ char: string; selected: boolean }>> = [];

  constructor(private readonly rows = 50, private readonly columns = 200) {}

  private position(row: number, column: number) {
    this.row = Math.max(0, Math.min(this.rows - 1, row));
    this.column = Math.max(0, Math.min(this.columns - 1, column));
  }

  private apply(command: string) {
    if (this.control.startsWith("?")) {
      const codes = this.control.slice(1).split(";").map(Number);
      if ((command === "h" || command === "l") && (codes.includes(1049) || codes.includes(47) || codes.includes(1047))) {
        this.cells = [];
        this.position(0, 0);
      }
      return;
    }
    const args = this.control === "" ? [0] : this.control.split(";").map(Number);
    if (args.some(value => !Number.isFinite(value))) return;
    const [n = 0, column = 0] = args;
    const step = n || 1;
    if (command === "H" || command === "f") this.position(step - 1, (column || 1) - 1);
    else if (command === "A") this.position(this.row - step, this.column);
    else if (command === "B") this.position(this.row + step, this.column);
    else if (command === "C") this.position(this.row, this.column + step);
    else if (command === "D") this.position(this.row, this.column - step);
    else if (command === "G") this.position(this.row, step - 1);
    else if (command === "J" && n === 2) this.cells = [];
    else if (command === "J" && n === 0) {
      (this.cells[this.row] ?? []).splice(this.column);
      this.cells.splice(this.row + 1);
    } else if (command === "K") {
      const cells = this.cells[this.row];
      if (n === 2) this.cells[this.row] = [];
      else if (cells && n === 0) cells.splice(this.column);
      else if (cells && n === 1) for (let i = 0; i <= this.column; i++) delete cells[i];
    } else if (command === "m") {
      for (let i = 0; i < args.length; i++) {
        const style = args[i]!;
        // Skip extended 256-color (`38;5;N` / `48;5;N`) and truecolor (`38;2;R;G;B` / `48;2;R;G;B`) parameters.
        if (style === 38 || style === 48) {
          const mode = args[i + 1];
          if (mode === 5) i += 2;
          else if (mode === 2) i += 4;
          continue;
        }
        if (style === 7) this.inverse = true;
        else if (style === 0 || style === 27) this.inverse = false;
      }
    }
  }

  consume(chunk: string) {
    for (const char of chunk) {
      if (this.mode === "escape") {
        this.control = "";
        this.mode = char === "[" ? "csi" : char === "]" ? "osc" : char === "O" ? "ss3" : "text";
      } else if (this.mode === "csi") {
        if (/^[\x40-\x7e]$/.test(char)) {
          this.apply(char);
          this.mode = "text";
        } else {
          this.control += char;
          if (this.control.length > 64) this.mode = "text";
        }
      } else if (this.mode === "osc") {
        if (char === "\x07") this.mode = "text";
        else if (char === "\x1b") this.mode = "osc-end";
      } else if (this.mode === "osc-end") this.mode = char === "\\" ? "text" : "osc";
      else if (this.mode === "ss3") this.mode = "text";
      else if (char === "\x1b") this.mode = "escape";
      else if (char === "\r") this.column = 0;
      else if (char === "\n") {
        if (this.row === this.rows - 1) this.cells.shift();
        else this.row++;
      } else if (char === "\b") this.position(this.row, this.column - 1);
      else if (char === "\t") this.position(this.row, (Math.floor(this.column / 8) + 1) * 8);
      else if (char >= " " && char !== "\x7f") {
        const cp = char.codePointAt(0) ?? 0;
        const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf)
          || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
          || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
        const row = (this.cells[this.row] ??= []);
        row[this.column] = { char, selected: this.inverse };
        if (wide && this.column + 1 < this.columns) row[this.column + 1] = { char: "", selected: this.inverse };
        this.position(this.row, this.column + (wide ? 2 : 1));
      }
    }
  }

  view() {
    return this.cells.map(row => ({
      text: Array.from(row, cell => cell?.char ?? " ").join("").trim(),
      selected: row.some(cell => cell?.selected),
    })).filter(Boolean);
  }

  renderAnsi() {
    const lines = this.cells.map(row => row ? Array.from(row, cell =>
      cell?.selected ? "\x1b[7m" + cell.char + "\x1b[0m" : cell?.char ?? " ").join("") : "");
    return "\x1b[0m\x1b[2J\x1b[H" + Array.from(lines, line => line ?? "").join("\r\n")
      + "\x1b[" + (this.row + 1) + ";" + (this.column + 1) + "H";
  }
}
/** Holds only a possible credential prefix so split chunks cannot publish partial echoes. */
export class TerminalCredentialRedactor {
  private pending = "";
  constructor(private readonly credential: string) {}

  consume(chunk: string) {
    if (!this.credential) return chunk;
    let text = this.pending + chunk;
    this.pending = "";
    let masked = "";
    for (let at = text.indexOf(this.credential); at >= 0; at = text.indexOf(this.credential)) {
      masked += text.slice(0, at) + "[redacted]";
      text = text.slice(at + this.credential.length);
    }
    for (let count = Math.min(text.length, this.credential.length - 1); count > 0; count--) {
      if (this.credential.startsWith(text.slice(-count))) {
        this.pending = text.slice(-count);
        return masked + text.slice(0, -count);
      }
    }
    return masked + text;
  }
}
