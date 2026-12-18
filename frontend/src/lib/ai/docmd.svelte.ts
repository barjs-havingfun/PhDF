// The AI reads documents as Markdown, not the PDF (far fewer tokens). The whole document is
// converted once, in the background, when the user is about to ask (the ✦ menu or Ask AI
// opens, or a chat message is sent); ranges are cut from it (backend ai_context). A question
// that needs more than a few pages waits for the copy, with "Send without waiting".
import { api, type MarkdownStatus } from "../api";
import type { Tab } from "../tab.svelte";

/** Pages converted on the spot instead of waiting for the whole copy. */
const QUICK = 40;
/** Bigger documents take minutes: a chat message about one goes out with the pages around the
 *  current one while the whole copy is still being made. */
const BIG = 300;

/** The conversion a question waits for (shown in the chat; null when none). */
export const prep = $state({
  waiting: null as null | { title: string; done: number; total: number },
});

let skipWait: (() => void) | null = null;

/** "Send without waiting": the question goes out pointing at the PDF instead. */
export function sendWithoutWaiting() {
  skipWait?.();
}

// Read as Markdown, per file (by path: the id changes with every save); on unless turned off.
const key = (tab: Tab) => `ai.markdown.${tab.path.toLowerCase()}`;

export async function markdownOn(tab: Tab): Promise<boolean> {
  if (tab.isComic) return false; // pictures, no text
  return (await (await api()).get_setting<boolean | null>(key(tab), null)) ?? true;
}

export async function setMarkdownOn(tab: Tab, on: boolean) {
  (await api()).set_setting(key(tab), on);
}

/** Start converting the whole document (once); the status. */
export async function prepare(tab: Tab): Promise<MarkdownStatus | null> {
  if (!(await markdownOn(tab))) return null;
  return (await api()).ai_markdown_prepare(tab.doc.docId);
}

export interface DocText {
  path: string; // the Markdown file
  first: number; // PDF pages it holds (0-based)
  last: number;
}

/** Pages [first, last] as a Markdown file for the AI, or null (Read as Markdown is off, or the
 *  user didn't wait): then the AI is pointed at the PDF. */
export async function docText(tab: Tab, first: number, last: number): Promise<DocText | null> {
  const status = await prepare(tab);
  if (!status) return null;
  const py = await api();
  if (status.state !== "ready" && last - first + 1 > QUICK && !(await waitFor(tab, status))) return null;
  const ctx = await py.ai_context(tab.doc.docId, first, last);
  return { path: ctx.path, first: ctx.first, last: ctx.last };
}

/** Wait for the whole copy; false if the user chose to send without it (or it failed). */
async function waitFor(tab: Tab, status: MarkdownStatus): Promise<boolean> {
  const py = await api();
  let skipped = false;
  skipWait?.();
  skipWait = () => (skipped = true);
  try {
    while (!skipped && status.state === "working") {
      prep.waiting = { title: tab.title, done: status.done, total: status.total };
      await new Promise((r) => setTimeout(r, 600));
      status = await py.ai_markdown_status(tab.doc.docId);
    }
    return !skipped && status.state === "ready";
  } finally {
    prep.waiting = null;
    skipWait = null;
  }
}

/** For a chat message: the whole document, or (a big one not converted yet) the pages around
 *  the one shown. */
export async function chatText(tab: Tab): Promise<DocText | null> {
  const status = await prepare(tab);
  if (!status) return null;
  const last = tab.pageCount - 1;
  if (status.state !== "ready" && tab.pageCount > BIG) {
    const first = Math.max(0, tab.page - 5);
    return docText(tab, first, Math.min(last, first + QUICK - 1));
  }
  return docText(tab, 0, last);
}

/** PhDF's own context at the start of a question ("Read the file …"), split from what was
 *  asked, so the chat shows the question and folds the rest. */
export function splitQuestion(q: string): { context: string; ask: string } {
  if (!/^(Read the file "|Open "|From “|The document open in PhDF)/.test(q)) return { context: "", ask: q };
  const cut = q.lastIndexOf("\n\n");
  if (cut < 0) return { context: q, ask: "" };
  return { context: q.slice(0, cut).trim(), ask: q.slice(cut).trim() };
}

/** How a prompt names the Markdown copy (and when to open the PDF instead). */
export function readLine(text: DocText, tab: Tab, what: string): string {
  const pages = text.first === text.last ? `page ${text.first + 1}` : `pages ${text.first + 1}–${text.last + 1}`;
  return (
    `Read the file "${text.path}". It is the text of ${what} (“${tab.title}”, ${pages}), converted to Markdown from "${tab.path}". ` +
    `Lines like <!-- PDF page 12 --> mark where each PDF page starts: "page" means those numbers (the printed page numbers can differ). ` +
    `Open the original only for a figure, a table or an equation you need exactly.`
  );
}
