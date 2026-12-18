// The AI terminal: one or more terminal tabs per window, each its own xterm + shell. Panels (side /
// bottom dock) adopt their DOM elements, so moving or collapsing the panel never restarts a shell
// or loses its scrollback. Only the active tab is shown; the others keep running.
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { api, termStreamUrl } from "../api";
import { notify } from "../notify.svelte";
import { copyText, isMac, isWindows } from "../platform";
import type { Tab } from "../tab.svelte";
import { chatText, readLine, splitQuestion } from "./docmd.svelte";

export type Dock = "side" | "bottom";
export type ResumeMode = "ask" | "continue" | "new";

/** What the header shows for a terminal tab. */
export interface TermTab {
  id: number;
  name: string; // "Shell 2"
  ai: string | null; // "claude" / "codex" when running
}

export const term = $state({
  open: false,
  dock: "side" as Dock,
  collapsed: false,
  sideFraction: 0.45, // terminal's share of the side column when the note is shown with it
  below: false, // side dock: the terminal below the note instead of above it
  sideWidth: 0.4, // side column width (fraction of the pane) when no note is shown
  bottomHeight: 260, // px
  paneId: null as number | null, // pane whose side column hosts the terminal
  dragging: false,
  dropTarget: null as Dock | null,
  tabs: [] as TermTab[],
  active: null as number | null, // id of the shown tab
  ai: null as string | null, // AI running in the active tab
  ready: false, // a terminal exists (panels attach it once this is true)
  guideOpen: false, // the "How to set up an AI" sheet
  /** Default AI agent: a command ("claude", "codex", the user's own), "" for a plain shell,
   *  null until the user has chosen. New terminals start it by themselves. */
  agent: null as string | null,
  agentAsk: false, // the "Add an AI agent" card is shown in the panel
  pickFor: null as number | null, // a tab opened with + that asks which agent to start
  /** Asking before an agent starts: continue its last session (`flag`) or a new one. */
  resumeAsk: null as { id: number; name: string; flag: string } | null,
  /** Starting an agent that can resume: ask, or always continue / always start new. */
  resume: "ask" as ResumeMode,
  font: { name: "Default", size: 13 }, // terminal font (TERM_FONTS name) and size, remembered
  docFolder: null as string | null, // folder of the focused document (set by App)
  /** "chat": write and read in AiChat while the agent runs in the terminal behind it. */
  view: "chat" as "chat" | "terminal",
  chatFocus: 0, // bumped to focus the chat's text box (focusTerminal while the chat is shown)
  /** A question to finish in the chat box ("My own question…", Ask AI About This Page): PhDF's
   *  context (sent with it, shown as a chip) and the start of the question. */
  draft: null as null | { context: string; text: string; nonce: number },
  /** The question just sent, shown in the chat until the agent's log has it. */
  sent: null as null | { ask: string; at: number },
});

/** Agents whose answers PhDF can read (backend services/ai_transcript.py). */
export const CHAT_AGENTS = ["claude", "codex"];

/** The chat is shown instead of the terminal: chosen, and the agent (running or about to start)
 *  is one PhDF can read. A plain shell or another agent shows the terminal. */
export function chatShown(): boolean {
  if (term.view !== "chat") return false;
  const agent = term.ai ?? (term.agent ? term.agent.trim().split(/\s+/)[0].toLowerCase() : null);
  return !!agent && CHAT_AGENTS.includes(agent);
}

const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" };

/** "Claude Code" for "claude", else the command itself. */
export function agentLabel(command: string | null): string {
  if (!command) return "Shell only";
  return AGENT_NAMES[command.trim()] ?? command.trim();
}

export const HEADER_HEIGHT = 30;

/** The parts of a terminal tab that are not reactive state. */
interface Shell {
  xterm: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  session: string | null;
  cwd: string | null;
  output: boolean; // the shell has printed something (its prompt is up)
  agentStart: Promise<boolean> | null; // the default agent is being started in it
  gl: boolean; // the WebGL renderer was tried (it needs the element on the page)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const shells = new Map<number, Shell>();
let nextId = 1;
let container: HTMLElement | null = null; // the panel body currently showing the terminals
let starting: Promise<void> | null = null;

const activeShell = () => (term.active !== null ? shells.get(term.active) : undefined);

/** The shown tab's shell session (the reading area reads its AI's answers). */
export const activeSession = () => activeShell()?.session ?? null;
const tabOf = (id: number) => term.tabs.find((t) => t.id === id);

// --- layout persistence -------------------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | undefined;
export function saveLayout() {
  clearTimeout(saveTimer);
  const { dock, collapsed, sideFraction, sideWidth, bottomHeight, below, view } = term;
  const layout = { dock, collapsed, sideFraction, sideWidth, bottomHeight, below, view };
  saveTimer = setTimeout(() => api().then((py) => py.set_setting("terminal.layout", layout)), 400);
}

export async function loadLayout() {
  const saved = await (await api()).get_setting<Partial<typeof term> | null>("terminal.layout", null);
  if (saved) {
    const { dock, collapsed, sideFraction, sideWidth, bottomHeight, below = false, view = "chat" } = saved;
    Object.assign(term, { dock, collapsed, sideFraction, sideWidth, bottomHeight, below, view });
  }
  const font = await (await api()).get_setting<typeof term.font | null>("terminal.font", null);
  if (font) await setFont(font, false);
}

// --- font ---------------------------------------------------------------------------------------------

/** JetBrains Mono (regular + bold) loaded before xterm measures its cells. */
async function loadBundledFont(size: number) {
  await Promise.all([import("@fontsource/jetbrains-mono/400.css"), import("@fontsource/jetbrains-mono/700.css")]);
  await Promise.all(
    ["400", "700"].map((w) => document.fonts.load(`${w} ${size}px "JetBrains Mono"`).catch(() => {})),
  );
}

const FALLBACK = '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", "Ubuntu Mono", "Liberation Mono", monospace';

/** Font choices; one that is not installed falls back to the default list. */
export const TERM_FONTS = [
  { name: "Default", family: `"JetBrains Mono", ${FALLBACK}` }, // bundled, the same everywhere
  { name: "Cascadia Mono", family: `"Cascadia Mono", ${FALLBACK}` },
  { name: "Consolas", family: `Consolas, ${FALLBACK}` },
  { name: "Courier New", family: `"Courier New", ${FALLBACK}` },
  { name: "SF Mono / Menlo", family: `"SF Mono", Menlo, ${FALLBACK}` },
  { name: "DejaVu Sans Mono", family: `"DejaVu Sans Mono", ${FALLBACK}` },
];
export const TERM_SIZES = { min: 9, max: 28 };

/** Change the terminals' font and / or size (all tabs), remembered. */
export async function setFont(change: Partial<typeof term.font>, save = true) {
  const next = { ...term.font, ...change };
  next.size = Math.min(TERM_SIZES.max, Math.max(TERM_SIZES.min, Math.round(next.size)));
  if (!TERM_FONTS.some((f) => f.name === next.name)) next.name = "Default"; // also the old "JetBrains Mono"
  if (next.name === "Default") await loadBundledFont(next.size);
  term.font = next;
  const family = TERM_FONTS.find((f) => f.name === next.name)!.family;
  for (const s of shells.values()) {
    s.xterm.options.fontFamily = family;
    s.xterm.options.fontSize = next.size;
  }
  refit();
  if (save) (await api()).set_setting("terminal.font", next);
}

// --- folder ---------------------------------------------------------------------------------------------

/** Move the terminal to `folder` (the open PDF's): `cd` in the shown shell, or, when an AI runs
 *  there (it would read the command as a prompt), a new terminal tab in that folder. */
export async function goToFolder(folder: string) {
  const shell = activeShell();
  if (!shell?.session || term.active === null) return newTab(folder);
  if (await runningAi()) {
    await newTab(folder);
    notify.show({ text: "An AI runs in that terminal, so a new one was opened in the PDF's folder." }, 3500);
    return;
  }
  await changeFolder(shell, folder);
  focusTerminal();
}

/** `cd` the shell into `folder` (quoted for PowerShell or a POSIX shell). */
async function changeFolder(shell: Shell, folder: string) {
  if (!shell.session) return;
  const command = isWindows
    ? `Set-Location -LiteralPath '${folder.replace(/'/g, "''")}'`
    : `cd '${folder.replace(/'/g, `'\\''`)}'`;
  // Cleared right away, so the command doesn't stay on screen.
  (await api()).term_write(shell.session, command + (isWindows ? "; Clear-Host" : " && clear") + "\r");
  shell.cwd = folder;
}

// --- continue the last session? ---------------------------------------------------------------------

/** How each known agent resumes its last session in the current folder. */
// Checked against the CLIs' own help (Codex 0.163, Gemini CLI 0.64); re-check when they update.
const RESUME: Record<string, string> = { claude: "--continue", codex: "resume --last", gemini: "--resume latest" };

let resumeAnswer: ((answer: boolean | null) => void) | null = null;

/** Ask (bar at the bottom of the tab) whether to continue the last session; null = cancelled.
 *  Not asked once the user chose "always" (`term.resume`). */
function askResume(id: number, command: string): Promise<boolean | null> {
  if (term.resume !== "ask") return Promise.resolve(term.resume === "continue");
  resumeAnswer?.(null);
  return new Promise((resolve) => {
    term.resumeAsk = { id, name: agentLabel(command), flag: RESUME[command.trim().split(/\s+/)[0].toLowerCase()] };
    resumeAnswer = (answer) => {
      term.resumeAsk = null;
      resumeAnswer = null;
      resolve(answer);
    };
  });
}

/** The resume bar's buttons: true = continue, false = new session, null = cancel; `always`
 *  remembers the answer (changed back in Settings → AI). */
export function answerResume(answer: boolean | null, always = false) {
  if (always && answer !== null) setResumeMode(answer ? "continue" : "new");
  resumeAnswer?.(answer);
  setTimeout(focusTerminal, 50);
}

// --- xterm + shell --------------------------------------------------------------------------------

function theme() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = css.colorScheme === "dark";
  const surface = v("--surface") || (dark ? "#2c2c2e" : "#ffffff");
  return {
    background: surface,
    foreground: v("--text") || (dark ? "#f5f5f7" : "#1d1d1f"),
    cursor: v("--accent") || "#0a84ff",
    cursorAccent: surface,
    selectionBackground: dark ? "rgba(10, 132, 255, 0.45)" : "rgba(0, 122, 255, 0.25)",
    selectionInactiveBackground: dark ? "rgba(255, 255, 255, 0.15)" : "rgba(0, 0, 0, 0.1)",
    scrollbarSliderBackground: dark ? "rgba(255, 255, 255, 0.18)" : "rgba(0, 0, 0, 0.18)",
    scrollbarSliderHoverBackground: dark ? "rgba(255, 255, 255, 0.3)" : "rgba(0, 0, 0, 0.3)",
    scrollbarSliderActiveBackground: dark ? "rgba(255, 255, 255, 0.4)" : "rgba(0, 0, 0, 0.4)",
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
  };
}

// Apple's system colors, toned so dim and bright text stay readable on PhDF's surfaces.
const LIGHT_ANSI = {
  black: "#1d1d1f", red: "#d70015", green: "#248a3d", yellow: "#a05a00", blue: "#0040dd",
  magenta: "#ad1f8f", cyan: "#0071a4", white: "#8e8e93",
  brightBlack: "#6e6e73", brightRed: "#ff3b30", brightGreen: "#34c759", brightYellow: "#c27c00",
  brightBlue: "#007aff", brightMagenta: "#bf5af2", brightCyan: "#1f7fd6", brightWhite: "#3a3a3c",
};
const DARK_ANSI = {
  black: "#48484a", red: "#ff6961", green: "#30d158", yellow: "#ffd60a", blue: "#409cff",
  magenta: "#da8fff", cyan: "#5ac8fa", white: "#d1d1d6",
  brightBlack: "#8e8e93", brightRed: "#ff8a80", brightGreen: "#5de07a", brightYellow: "#ffe45c",
  brightBlue: "#70b5ff", brightMagenta: "#e5a8ff", brightCyan: "#8fe0ff", brightWhite: "#ffffff",
};

let themeWatched = false;

async function createShell(id: number, cwd: string | null): Promise<Shell> {
  const [{ Terminal }, { FitAddon }, { Unicode11Addon }, { WebLinksAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-unicode11"),
    import("@xterm/addon-web-links"),
    import("@xterm/xterm/css/xterm.css"),
    term.font.name === "Default" ? loadBundledFont(term.font.size) : null,
  ]);
  const host = document.createElement("div");
  host.className = "phdf-xterm";
  host.style.cssText = "position:absolute;inset:0;padding:6px 4px 4px 10px;";
  const xterm = new Terminal({
    fontFamily: TERM_FONTS.find((f) => f.name === term.font.name)?.family ?? FALLBACK,
    fontSize: term.font.size,
    lineHeight: 1.15,
    cursorBlink: true,
    cursorStyle: "bar",
    cursorInactiveStyle: "outline",
    scrollback: 10000,
    macOptionIsMeta: true,
    allowProposedApi: true, // the unicode11 width tables
    theme: theme(),
  });
  const fit = new FitAddon();
  xterm.loadAddon(fit);
  // AI CLIs draw with emoji and box characters: measure them as wide as the shell does.
  xterm.loadAddon(new Unicode11Addon());
  xterm.unicode.activeVersion = "11";
  // Web links open in PhDF's preview window.
  xterm.loadAddon(new WebLinksAddon((_e, url) => api().then((py) => py.peek_url(url, true))));
  xterm.attachCustomKeyEventHandler((e) => clipboardKeys(xterm, e));
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    rightClick(xterm);
  });
  const shell: Shell = { xterm, fit, host, session: null, cwd, output: false, agentStart: null, gl: false };
  xterm.onData((data) => {
    if (term.pickFor === id && data.includes("\r")) term.pickFor = null; // typed a command: no question
    if (shell.session) api().then((py) => py.term_write(shell.session!, data));
    else if (data === "\r") restartShell(id);
  });
  xterm.onResize(({ cols, rows }) => {
    if (shell.session) api().then((py) => py.term_resize(shell.session!, cols, rows));
  });
  if (!themeWatched) {
    themeWatched = true;
    // Theme changed (OS or Settings): the CSS colors are already new.
    addEventListener("phdf:theme", () => {
      for (const s of shells.values()) s.xterm.options.theme = theme();
    });
  }
  return shell;
}

/** Ctrl+C copies when text is selected (else it interrupts, as always); Ctrl+Shift+C copies,
 *  Ctrl+V / Ctrl+Shift+V paste. On a Mac ⌘C / ⌘V already work through the browser. */
function clipboardKeys(xterm: Terminal, e: KeyboardEvent): boolean {
  if (e.type !== "keydown" || isMac || !e.ctrlKey || e.altKey) return true;
  const key = e.key.toLowerCase();
  if (key === "c" && (e.shiftKey || xterm.hasSelection())) {
    if (xterm.hasSelection()) copyText(xterm.getSelection()).catch(() => {});
    xterm.clearSelection();
    e.preventDefault();
    return false;
  }
  if (key === "v") return false; // the browser's paste event reaches xterm, which pastes it
  return true;
}

/** Right-click: copy the selection, or paste when nothing is selected (like Windows Terminal). */
async function rightClick(xterm: Terminal) {
  if (xterm.hasSelection()) {
    await copyText(xterm.getSelection()).catch(() => {});
    xterm.clearSelection();
    return;
  }
  const text = await navigator.clipboard?.readText().catch(() => "");
  if (text) xterm.paste(text);
  xterm.focus();
}

/** Show the shell's output as it comes: streamed from the render server, not polled through the
 *  JS bridge (an AI CLI redraws its screen many times a second). */
async function pump(id: number, shell: Shell, sessionId: string) {
  const py = await api();
  const decoder = new TextDecoder();
  for (let failures = 0; shell.session === sessionId && failures < 5; ) {
    try {
      const res = await fetch(termStreamUrl(sessionId), { cache: "no-store" });
      if (!res.ok || !res.body) throw new Error(String(res.status));
      const reader = res.body.getReader();
      failures = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done || shell.session !== sessionId) break;
        shell.xterm.write(decoder.decode(value, { stream: true }));
        shell.output = true;
      }
    } catch {
      failures++;
      await sleep(200);
    }
    if (shell.session !== sessionId) return;
    // The stream ended: the shell exited, or the connection dropped (then read on).
    const r = await py.term_read(sessionId, 0);
    if (r.data) shell.xterm.write(r.data);
    if (!r.alive) break;
  }
  if (shell.session !== sessionId) return;
  shell.session = null;
  const tab = tabOf(id);
  if (tab) tab.ai = null;
  if (term.active === id) term.ai = null;
  shell.xterm.write("\r\n\x1b[2m[shell exited: press Enter to start a new one]\x1b[0m\r\n");
}

async function startShell(id: number) {
  const shell = shells.get(id);
  if (!shell) return;
  const py = await api();
  const { cols, rows } = shell.xterm;
  const sessionId = await py.term_start(shell.cwd, cols, rows);
  shell.session = sessionId;
  shell.output = false;
  pump(id, shell, sessionId);
}

/** The GPU renderer: much faster for busy screens than the DOM one. Falls back to the DOM
 *  renderer when WebGL is missing or its context is lost (sleep, driver reset). */
async function useWebgl(shell: Shell) {
  if (shell.gl) return;
  shell.gl = true;
  try {
    const { WebglAddon } = await import("@xterm/addon-webgl");
    const gl = new WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    shell.xterm.loadAddon(gl);
  } catch {
    // stays on the DOM renderer
  }
}

/** Show the active tab's terminal in the panel body (the others stay there, hidden). */
function showActive() {
  for (const [id, shell] of shells) {
    shell.host.style.display = id === term.active ? "" : "none";
    // A panel that was closed leaves a detached body behind; the next panel attaches again.
    if (!container?.isConnected) continue;
    if (shell.host.parentElement !== container) container.appendChild(shell.host);
    if (!shell.xterm.element) shell.xterm.open(shell.host);
    if (id === term.active) useWebgl(shell);
  }
  term.ai = term.active !== null ? (tabOf(term.active)?.ai ?? null) : null;
  refit();
}

/** Add a terminal tab running a new shell in `folder` and show it; `autoStart` starts the
 *  default agent in it. */
async function addTab(folder: string | null, autoStart = true): Promise<number> {
  const id = nextId++;
  const shell = await createShell(id, folder);
  shells.set(id, shell);
  term.tabs.push({ id, name: `Shell ${id}`, ai: null });
  term.active = id;
  term.ready = true;
  showActive();
  await startShell(id);
  if (autoStart && term.agent) {
    // Not awaited: the panel shows the shell at once; askAi waits for this when it needs the AI.
    const start = startAi(term.agent, id);
    shell.agentStart = start;
    start.finally(() => shell.agentStart === start && (shell.agentStart = null));
  }
  return id;
}

/** The folder of the shell that gets AI requests (null: the backend used the home folder). */
export function terminalFolder(): string | null {
  return target()?.cwd ?? null;
}

/** Make sure a terminal exists and its shell runs (the first one starts in `folder`). */
export async function ensureTerminal(folder: string | null) {
  const shell = activeShell();
  if (shell?.session) return;
  starting ??= (async () => {
    if (!shell) await addTab(folder);
    else await startShell(term.active!);
  })();
  try {
    await starting;
  } finally {
    starting = null;
  }
}

/** A new terminal tab (+), in the same folder as the one shown (or `folder`). It opens a plain
 *  shell and asks which installed agent to start in it (`term.pickFor`). */
export async function newTab(folder: string | null = activeShell()?.cwd ?? null) {
  term.pickFor = await addTab(folder, false);
  setTimeout(focusTerminal, 50);
}

/** The new tab's question answered: start `command` in it, or "" for just the shell. */
export function startInNewTab(command: string) {
  const id = term.pickFor;
  term.pickFor = null;
  if (command && id !== null) startAi(command, id);
  setTimeout(focusTerminal, 50);
}

export function activateTab(id: number) {
  if (!shells.has(id)) return;
  term.active = id;
  showActive();
  setTimeout(focusTerminal, 50);
}

/** Close a terminal tab and its shell; the panel hides when the last one closes. */
export async function closeTab(id: number) {
  const shell = shells.get(id);
  if (!shell) return;
  const i = term.tabs.findIndex((t) => t.id === id);
  shells.delete(id);
  term.tabs.splice(i, 1);
  if (term.active === id) term.active = (term.tabs[i] ?? term.tabs[i - 1])?.id ?? null;
  if (term.pickFor === id) term.pickFor = null;
  if (term.resumeAsk?.id === id) answerResume(null);
  const session = shell.session;
  shell.session = null; // stops its reader loop
  shell.xterm.dispose();
  shell.host.remove();
  if (!term.tabs.length) {
    term.ready = false;
    closeTerminal();
  }
  showActive();
  if (session) (await api()).term_close(session);
}

async function restartShell(id: number) {
  const shell = shells.get(id);
  if (!shell) return;
  if (shell.session) {
    const old = shell.session;
    shell.session = null;
    (await api()).term_close(old);
  }
  const tab = tabOf(id);
  if (tab) tab.ai = null;
  if (term.active === id) term.ai = null;
  shell.xterm.reset();
  await startShell(id);
}

/** Restart the shell of the tab that is shown. */
export async function restart() {
  if (term.active !== null) await restartShell(term.active);
}

/** Put the terminals into `el` (called by whichever panel currently shows them). */
export function attach(el: HTMLElement) {
  container = el;
  showActive();
}

// Resizing the panel fires many times, and an AI CLI redraws its whole screen for each new size:
// fit once the size settles (xterm tells the shell only when rows / columns change).
let refitTimer: ReturnType<typeof setTimeout> | undefined;
export function refit() {
  clearTimeout(refitTimer);
  refitTimer = setTimeout(() => {
    const shell = activeShell();
    if (shell?.host.isConnected && shell.host.clientWidth > 0 && shell.host.clientHeight > 0) shell.fit.fit();
  }, 80);
}

export function focusTerminal() {
  if (chatShown()) term.chatFocus++;
  else activeShell()?.xterm.focus();
}

/** The lines on the AI terminal's screen now (the chat looks for the agent's questions there). */
export function screenLines(): string[] {
  const shell = target();
  if (!shell) return [];
  const buffer = shell.xterm.buffer.active;
  const lines: string[] = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + shell.xterm.rows; y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  return lines;
}

/** Type keys into the AI's terminal (a choice's number, Esc to stop). */
export async function sendKeys(data: string) {
  const session = target()?.session;
  if (session) (await api()).term_write(session, data);
}

// The document the chat is about (the focused PDF / e-book; set by App).
let chatDoc: () => Tab | null = () => null;
export function setChatDoc(get: () => Tab | null) {
  chatDoc = get;
}

/** Per terminal tab: the text file its agent was last pointed at (said once, not per message). */
const told = new Map<number, string>();

/** A message from the chat box: to the running agent, else the default one starts first. The
 *  first message about a document also names its Markdown copy, so the agent reads that and not
 *  the PDF (far fewer tokens). */
export async function sendChat(text: string) {
  const tab = chatDoc();
  let head = "";
  if (tab && !tab.isComic) {
    await openTerminal(term.docFolder, term.paneId); // a wait for the copy shows in the panel
    const doc = await chatText(tab).catch(() => null);
    const id = targetTab()?.id ?? term.active;
    const said = doc?.path ?? tab.path;
    if (id !== null && told.get(id) !== said) {
      head = doc
        ? readLine(doc, tab, doc.first === 0 && doc.last === tab.pageCount - 1 ? "the document open in PhDF" : "the pages around the one open in PhDF")
        : `The document open in PhDF: "${tab.path}".`;
      head += "\n\n";
      told.set(id, said);
    }
  }
  return askAi(head + text, true, term.docFolder, term.paneId);
}

/** The chat's "Start" button: the default agent in the shown terminal tab. */
export async function startDefaultAgent() {
  await openTerminal(term.docFolder, term.paneId);
  if (term.agent && !(await runningAi())) await startAi(term.agent);
}

export async function openTerminal(folder: string | null, paneId: number | null) {
  await loadAgent(); // a new shell starts the default agent
  await ensureTerminal(folder); // create it first, so the panel has something to show
  term.open = true;
  term.collapsed = false;
  if (term.dock === "side" && paneId !== null) term.paneId = paneId;
  if (term.agent === null) term.agentAsk = true; // first time: which AI agent?
  saveLayout();
  setTimeout(focusTerminal, 50);
}

// --- the default agent ------------------------------------------------------------------------------

let agentLoaded: Promise<void> | null = null;

export function loadAgent(): Promise<void> {
  agentLoaded ??= api().then(async (py) => {
    const [agent, resume] = await Promise.all([
      py.get_setting<string | null>("ai.agent", null),
      py.get_setting<ResumeMode>("ai.resume", "ask"),
    ]);
    term.agent = agent ?? null;
    term.resume = resume ?? "ask";
  });
  return agentLoaded;
}

export async function setResumeMode(mode: ResumeMode) {
  term.resume = mode;
  (await api()).set_setting("ai.resume", mode);
}

export async function setAgent(command: string) {
  term.agent = command.trim();
  (await api()).set_setting("ai.agent", term.agent);
}

/** Waiting for the user to pick an agent (an Ask AI request that came first). */
let pendingAsk: (() => Promise<void>) | null = null;

/** The "Add an AI agent" card: save the choice, then start it (or send what was waiting). */
export async function chooseAgent(command: string) {
  await setAgent(command);
  term.agentAsk = false;
  const pending = pendingAsk;
  pendingAsk = null;
  if (!term.agent) return; // a plain shell
  if (pending) return pending();
  if (!(await runningAi())) await startAi(term.agent);
}

export function dismissAgentAsk() {
  term.agentAsk = false;
  pendingAsk = null;
}

// --- talking to the AI ------------------------------------------------------------------------------

/** Check which AI runs in each tab; returns the one in the tab that is shown. */
export async function runningAi(): Promise<string | null> {
  const py = await api();
  await Promise.all(
    term.tabs.map(async (tab) => {
      const session = shells.get(tab.id)?.session;
      tab.ai = session ? await py.term_ai(session) : null;
    }),
  );
  term.ai = term.active !== null ? (tabOf(term.active)?.ai ?? null) : null;
  return term.ai;
}

/** The tab that gets AI requests: the one shown, or else one where an AI already runs. */
function targetTab(): TermTab | undefined {
  return term.tabs.find((t) => t.id === term.active && t.ai) ?? term.tabs.find((t) => t.ai);
}

function target(): Shell | undefined {
  const tab = targetTab();
  return tab ? shells.get(tab.id) : activeShell();
}

/** Paste text as one block (bracketed paste, so newlines don't submit early); Enter optional. */
async function paste(text: string, submit: boolean) {
  const shell = activeShell();
  if (!shell) return;
  shell.xterm.paste(text);
  if (submit) {
    if (chatShown()) term.sent = { ask: splitQuestion(text).ask || text, at: Date.now() };
    // An agent takes a long paste in a moment later (Claude Code folds it into "[Pasted text
    // #1]"); an Enter that comes too soon is lost, so press it again while the paste still waits.
    await sleep(350);
    for (let i = 0; i < 4 && shell.session; i++) {
      (await api()).term_write(shell.session, "\r");
      await sleep(900);
      if (!screenLines().slice(-12).some((l) => /\[Pasted (text|content)/i.test(l))) break;
    }
  }
  focusTerminal();
}

/** Start an AI CLI in a terminal tab (the shown one by default) and wait until it is running.
 *  First the shell goes to the open document's folder (agents keep their sessions per folder),
 *  then, for agents that can, the user picks: continue the last session or a new one. */
async function startAi(command: string, id = term.active): Promise<boolean> {
  const shell = id !== null ? shells.get(id) : undefined;
  if (!shell?.session || id === null) return false;
  for (let i = 0; i < 30 && !shell.output; i++) await sleep(100); // until the prompt is up
  if (term.docFolder && term.docFolder !== shell.cwd) await changeFolder(shell, term.docFolder);
  let line = command;
  const flag = RESUME[command.trim().split(/\s+/)[0].toLowerCase()];
  if (flag) {
    const resume = await askResume(id, command);
    if (resume === null || !shells.get(id)?.session) return false;
    if (resume) line = `${command} ${flag}`;
  }
  (await api()).term_write(shell.session!, line + "\r");
  told.delete(id); // a new agent session knows nothing yet
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    if (!shells.has(id)) return false; // its tab was closed
    await runningAi();
    if (tabOf(id)?.ai) {
      await sleep(2500); // let its prompt appear
      return true;
    }
  }
  notify.show({
    text: `“${command}” did not start. Is it installed and on PATH?`,
    error: true,
    action: { label: "How to", run: () => (term.guideOpen = true) },
  });
  return false;
}

/**
 * Send text to the AI running in the terminal. If the shown tab runs none but another tab does,
 * that tab is used. If none runs, the default agent is started first (chosen on the spot the first
 * time): the text must never land in the plain shell, where it would run as commands.
 */
export async function askAi(text: string, submit: boolean, folder: string | null, paneId: number | null) {
  await openTerminal(folder, paneId);
  if (!submit && chatShown()) {
    // To finish typing first: in the chat box, not in the hidden terminal.
    const { context, ask } = splitQuestion(text.trim());
    term.draft = { context, text: ask, nonce: Date.now() };
    term.chatFocus++;
    return;
  }
  await runningAi();
  let withAi = targetTab();
  const starting = activeShell()?.agentStart;
  if (!withAi && starting) {
    if (!(await starting)) return; // it did not start: the error says so
    withAi = targetTab();
  }
  if (withAi) {
    if (withAi.id !== term.active) activateTab(withAi.id);
    return paste(text, submit);
  }
  const send = async () => {
    if (term.agent && (await startAi(term.agent))) await paste(text, submit);
  };
  if (term.agent) return send();
  pendingAsk = send; // after the user picks an agent on the card
  term.agentAsk = true;
}

/** Type a command into the terminal without running it (the user presses Enter). */
export async function typeIntoTerminal(command: string) {
  const folder = activeShell()?.cwd ?? null;
  if (!term.open) await openTerminal(folder, null);
  else await ensureTerminal(folder);
  const session = activeShell()?.session;
  if (session) (await api()).term_write(session, command);
  focusTerminal();
}

export async function closeTerminal() {
  term.open = false;
  saveLayout();
}
