// What the AI's terminal screen shows, for the chat view: a question with numbered choices
// (Claude Code's and Codex's permission prompts), a y/n question, and the "working" line.
// The CLIs draw these as text; when nothing is recognised the chat offers the terminal instead.

export interface Choice {
  key: string; // what is typed to pick it ("1", or the letter the CLI shows in brackets)
  label: string;
  selected: boolean; // the highlighted one (Enter would pick it)
}

export interface Prompt {
  question: string;
  choices: Choice[];
}

// Box-drawing borders around the CLIs' dialogs.
const BORDER = /^[\s│┃|╭╮╰╯─━┌┐└┘]+|[\s│┃|╭╮╰╯─━┌┐└┘]+$/g;
const clean = (line: string) => line.replace(BORDER, "").trim();

// "❯ 1. Yes", "  2. No, and tell Claude what to do differently", "› 1. Yes, proceed (y)"
const OPTION = /^([❯›>▶→]\s*)?(\d{1,2})[.)]\s+(.+)$/;
const KEY_HINT = /\s*\((\w)\)\s*$/;

/** The question with choices near the bottom of the screen, if one is waiting. */
export function findPrompt(lines: string[]): Prompt | null {
  const rows = lines.map(clean);
  let last = rows.length - 1;
  while (last >= 0 && !rows[last]) last--;
  // Choices: the lowest run of numbered lines, at most a few lines above the bottom (hints like
  // "Esc to cancel" follow them), one of them highlighted.
  for (let end = last; end >= Math.max(0, last - 6); end--) {
    if (!OPTION.test(rows[end])) continue;
    let start = end;
    while (start > 0 && (OPTION.test(rows[start - 1]) || (!rows[start - 1] && OPTION.test(rows[start - 2] ?? "")))) start--;
    const found = rows
      .slice(start, end + 1)
      .filter(Boolean)
      .map((row) => row.match(OPTION)!);
    if (found.length < 2 || found.some((m, i) => Number(m[2]) !== i + 1) || !found.some((m) => m[1])) return null;
    const choices = found.map(([, mark, num, text]) => {
      const hint = text.match(KEY_HINT);
      return { key: hint ? hint[1] : num, label: text.replace(KEY_HINT, "").trim(), selected: !!mark };
    });
    let q = start - 1;
    while (q >= 0 && !rows[q]) q--;
    return { question: q >= 0 ? rows[q] : "", choices };
  }
  // A plain yes / no question on one of the last lines.
  for (let i = last; i >= Math.max(0, last - 3); i--) {
    if (/\((y\/n)\)|\[(y\/n)\]/i.test(rows[i])) {
      return {
        question: rows[i].replace(/\s*[([]y\/n[)\]]\s*:?\s*$/i, ""),
        choices: [
          { key: "y", label: "Yes", selected: false },
          { key: "n", label: "No", selected: false },
        ],
      };
    }
  }
  return null;
}

/** The CLI's "working" line ("✻ Thinking… (esc to interrupt)"), without the hint; null when idle. */
export function workingLine(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = clean(lines[i]);
    if (/esc to interrupt/i.test(row)) {
      return (
        row
          .replace(/\s*\([^()]*esc to interrupt[^()]*\)?/i, "")
          .replace(/\s*[·•]\s*esc to interrupt.*$/i, "")
          .replace(/^[^\p{L}\p{N}]+/u, "")
          .trim() || "Working"
      );
    }
  }
  return null;
}
