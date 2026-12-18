import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({ api: vi.fn() }));

const { splitQuestion } = await import("../lib/ai/docmd.svelte");

describe("splitQuestion", () => {
  it("folds PhDF's context and keeps what was asked", () => {
    const q = 'Read the file "C:\\ai\\x-p3-3-r0.md". It is the text of this page ("Book", page 3).\n\nSummarize this page.';
    expect(splitQuestion(q)).toEqual({
      context: 'Read the file "C:\\ai\\x-p3-3-r0.md". It is the text of this page ("Book", page 3).',
      ask: "Summarize this page.",
    });
  });

  it("keeps a selection's quote in the context", () => {
    const q = "From “Book” (page 4):\n> a line\n> another\n\nFor more context, the page 4 as Markdown: \"x.md\".\n\nExplain this passage clearly.";
    const { context, ask } = splitQuestion(q);
    expect(ask).toBe("Explain this passage clearly.");
    expect(context).toContain("> a line");
  });

  it("leaves a typed question alone", () => {
    expect(splitQuestion("What is optimal feedback control?\n\nShort, please.")).toEqual({
      context: "",
      ask: "What is optimal feedback control?\n\nShort, please.",
    });
  });
});
