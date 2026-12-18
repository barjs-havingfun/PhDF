import { describe, expect, it } from "vitest";
import { findPrompt, workingLine } from "../lib/ai/prompt";

describe("findPrompt", () => {
  it("reads Claude Code's permission dialog", () => {
    const screen = [
      "● I'll list the files.",
      "",
      "╭──────────────────────────────────────────╮",
      "│ Bash command                              │",
      "│   ls -la                                  │",
      "│ Do you want to proceed?                   │",
      "│ ❯ 1. Yes                                  │",
      "│   2. Yes, and don't ask again for ls      │",
      "│   3. No, and tell Claude what to do (esc) │",
      "╰──────────────────────────────────────────╯",
      "",
    ];
    expect(findPrompt(screen)).toEqual({
      question: "Do you want to proceed?",
      choices: [
        { key: "1", label: "Yes", selected: true },
        { key: "2", label: "Yes, and don't ask again for ls", selected: false },
        { key: "3", label: "No, and tell Claude what to do (esc)", selected: false },
      ],
    });
  });

  it("uses the letter a choice shows in brackets (Codex)", () => {
    const screen = ["Allow command?", "", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "", "Press enter to confirm"];
    const prompt = findPrompt(screen)!;
    expect(prompt.question).toBe("Allow command?");
    expect(prompt.choices.map((c) => c.key)).toEqual(["y", "2"]);
  });

  it("ignores a numbered list in an answer (nothing highlighted, or far above the bottom)", () => {
    expect(findPrompt(["Steps:", "1. Read", "2. Write", "", "> "])).toBeNull();
    const far = ["❯ 1. Yes", "  2. No", ...Array(10).fill("text")];
    expect(findPrompt(far)).toBeNull();
  });

  it("offers yes / no for a (y/n) question", () => {
    expect(findPrompt(["Overwrite notes.md? (y/n)"])).toEqual({
      question: "Overwrite notes.md?",
      choices: [
        { key: "y", label: "Yes", selected: false },
        { key: "n", label: "No", selected: false },
      ],
    });
  });
});

describe("workingLine", () => {
  it("keeps what the agent is doing, without the hint", () => {
    expect(workingLine(["✻ Thinking… (esc to interrupt)", "> "])).toBe("Thinking…");
    expect(workingLine(["✶ Reading… (12s · ↑ 1.2k tokens · esc to interrupt)"])).toBe("Reading…");
    expect(workingLine(["• Working (12s • esc to interrupt)"])).toBe("Working");
    expect(workingLine(["> ", "? for shortcuts"])).toBeNull();
  });
});
