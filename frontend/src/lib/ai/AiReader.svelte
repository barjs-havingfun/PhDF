<script lang="ts">
  // The reading area above the terminal: the AI's answers set like a note (headings, math, code,
  // tables), read from the agent's own session file (backend services/ai_transcript.py). Page
  // mentions ("p. 12", "page 12", "sayfa 12") jump in the PDF. The terminal below stays for
  // typing questions and answering the agent's permission prompts.
  import { onMount, tick } from "svelte";
  import { api, type AiPart, type AiTurn } from "../api";
  import { renderMarkdown } from "../md/render";
  import { copyText } from "../platform";
  import { notify } from "../notify.svelte";
  import Icon from "../Icon.svelte";
  import { splitQuestion } from "./docmd.svelte";
  import { activeSession, agentLabel, term } from "./terminal.svelte";

  /** The last answer is still being written (the chat shows Stop meanwhile). */
  let { busy = $bindable(false) }: { busy?: boolean } = $props();

  let turns = $state<AiTurn[]>([]);
  let status = $state<"none" | "unsupported" | "empty" | "ok">("none");
  let ai = $state<string | null>(null);
  let scroller = $state<HTMLDivElement>();
  let rev = -1;
  let file: string | null = null;
  let pinned = true; // follow new text while the user is at the bottom

  async function poll() {
    const session = activeSession();
    if (!session || term.collapsed) return;
    const r = await (await api()).ai_answers(session, rev);
    ai = r.ai;
    if (!r.ai) status = "none";
    else if (!r.file) status = r.supported === false ? "unsupported" : "empty";
    if (!r.file || !r.turns) return; // nothing new
    if (r.file !== file) pinned = true; // another session: start at its end
    file = r.file;
    rev = r.rev ?? -1;
    turns = r.turns;
    // The question just sent has reached the agent's log (or it's been a while): stop showing it.
    const sent = term.sent;
    const last = turns[turns.length - 1];
    if (sent && ((last && same(last.q, sent.ask)) || Date.now() - sent.at > 90_000)) term.sent = null;
    busy = !!turns.length && !turns[turns.length - 1].done;
    status = turns.length ? "ok" : "empty";
    if (pinned) {
      await tick();
      scroller?.scrollTo({ top: scroller.scrollHeight });
    }
  }

  onMount(() => {
    poll();
    const timer = setInterval(poll, 1000);
    return () => clearInterval(timer);
  });

  // A different terminal tab: read its answers from scratch.
  $effect(() => {
    void term.active;
    rev = -1;
    file = null;
    turns = [];
    poll();
  });

  const words = (s: string) => s.replace(/\s+/g, " ").trim();
  const same = (q: string, ask: string) => words(q).includes(words(ask).slice(0, 60));

  // Keep the question just sent in view.
  $effect(() => {
    if (term.sent) tick().then(() => scroller?.scrollTo({ top: scroller.scrollHeight }));
  });

  function onScroll() {
    if (scroller) pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  }

  // "p. 12" / "pp. 12" / "page 12" / "sayfa 12" become links, outside code.
  const PAGE = /\b(pp?\.|pages?|sayfa)\s?(\d{1,4})\b/gi;
  function withPageLinks(text: string): string {
    return text
      .split(/(```[\s\S]*?```|`[^`\n]*`)/)
      .map((part, i) => (i % 2 ? part : part.replace(PAGE, (m, _w, n) => `[${m}](#phdf-page-${n})`)))
      .join("");
  }

  const html = (text: string) => renderMarkdown(withPageLinks(text));

  /** Consecutive tool calls shown as one row of chips. */
  function groups(parts: AiPart[]): ({ text: string } | { tools: { tool: string; detail: string }[] })[] {
    const out: ({ text: string } | { tools: { tool: string; detail: string }[] })[] = [];
    for (const p of parts) {
      if ("text" in p) out.push({ text: p.text });
      else {
        const last = out[out.length - 1];
        if (last && "tools" in last) last.tools.push(p);
        else out.push({ tools: [p] });
      }
    }
    return out;
  }

  const answer = (turn: AiTurn) =>
    turn.parts
      .filter((p): p is { text: string } => "text" in p)
      .map((p) => p.text)
      .join("\n\n");

  function onClick(e: MouseEvent) {
    const a = (e.target as Element).closest?.("a[href^='#phdf-page-']");
    if (!a) return;
    e.preventDefault();
    const page = Number(a.getAttribute("href")!.slice("#phdf-page-".length)) - 1;
    dispatchEvent(new CustomEvent("phdf:ai-goto", { detail: { page } }));
  }

  async function copy(turn: AiTurn) {
    await copyText(answer(turn));
    notify.show({ text: "Answer copied" }, 1500);
  }

  /** Into the PDF's note or the vault (App does it for the focused document). */
  function send(turn: AiTurn, where: "note" | "vault") {
    const q = turn.q.split("\n").find((l) => l.trim()) ?? "";
    const title = q.length > 90 ? q.slice(0, 90) + "…" : q;
    const block = `**${agentLabel(ai)}** · ${title}\n\n${answer(turn)}\n`;
    dispatchEvent(new CustomEvent("phdf:ai-send", { detail: { where, block } }));
  }

  let expanded = $state<Set<number>>(new Set());
  function toggle(i: number) {
    const next = new Set(expanded);
    if (!next.delete(i)) next.add(i);
    expanded = next;
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="reader" bind:this={scroller} onscroll={onScroll} onclick={onClick}>
  {#if status === "ok"}
    {#each turns as turn, i (i)}
      {@const q = splitQuestion(turn.q)}
      <article class="turn">
        <div class="q" class:open={expanded.has(i)}>
          {#if q.context}
            <button class="ctx" title={expanded.has(i) ? "Hide what PhDF sent with it" : "Show what PhDF sent with it"} onclick={() => toggle(i)}>
              <Icon name="doc" size={11} /> Context
            </button>
            {#if expanded.has(i)}<div class="ctx-text">{q.context}</div>{/if}
          {/if}
          {#if q.ask}
            <button class="ask" title="Show the whole question" onclick={() => toggle(i)}>{q.ask}</button>
          {/if}
        </div>
        {#each groups(turn.parts) as g}
          {#if "text" in g}
            <div class="md-preview answer">{@html html(g.text)}</div>
          {:else}
            <div class="tools">
              {#each g.tools as t}<span class="chip" title={t.detail}>{t.tool}{#if t.detail}<i> · {t.detail}</i>{/if}</span>{/each}
            </div>
          {/if}
        {/each}
        {#if !turn.done && i === turns.length - 1}
          <div class="writing"><span></span><span></span><span></span></div>
        {:else if answer(turn)}
          <div class="actions">
            <button title="Copy the answer" onclick={() => copy(turn)}><Icon name="copy" size={13} /> Copy</button>
            <button title="Add the answer to this PDF's note" onclick={() => send(turn, "note")}><Icon name="mdnote" size={13} /> Add to note</button>
            <button title="Send the answer to your vault" onclick={() => send(turn, "vault")}><Icon name="vault" size={13} /> Vault</button>
          </div>
        {/if}
      </article>
    {/each}
  {/if}
  {#if term.sent}
    <article class="turn">
      <div class="q"><span class="ask">{term.sent.ask}</span></div>
      <div class="writing"><span></span><span></span><span></span></div>
    </article>
  {:else if status !== "ok"}
    <div class="hint">
      {#if status === "none"}
        <Icon name="sparkle" size={18} />
        <p>Write below, or select text in the PDF and choose <b>Ask AI</b>. The answers show up here, ready to read.</p>
      {:else if status === "unsupported"}
        <p>{agentLabel(ai)} answers in the terminal; PhDF can show answers here for Claude Code and Codex.</p>
      {:else}
        <p>Ask {agentLabel(ai)} something below; the answer shows up here.</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .reader {
    height: 100%;
    overflow-y: auto;
    padding: 10px 16px 24px;
    user-select: text;
    cursor: auto;
    --md-font: var(--font);
    --md-size: 14px;
    --md-line: 1.6;
    --md-letter: 0;
    --md-width: none;
  }

  .turn + .turn {
    margin-top: 18px;
    padding-top: 14px;
    border-top: 0.5px solid var(--separator);
  }

  .q {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    margin-bottom: 8px;
    padding: 6px 10px;
    border-left: 3px solid var(--accent);
    border-radius: 0 8px 8px 0;
    background: var(--hover);
    color: var(--secondary);
    font-size: 12.5px;
  }

  .ask {
    display: -webkit-box;
    width: 100%;
    text-align: left;
    white-space: pre-wrap;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    cursor: default;
  }

  .q.open .ask {
    display: block;
  }

  .ctx {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 7px;
    border-radius: 9px;
    background: var(--surface);
    font-size: 11px;
    color: var(--tertiary);
  }

  .ctx-text {
    font-size: 11.5px;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--tertiary);
  }

  .answer :global(> :first-child) {
    margin-top: 0;
  }

  .tools {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 6px 0;
  }

  .chip {
    max-width: 100%;
    overflow: hidden;
    padding: 1px 8px;
    border-radius: 10px;
    background: var(--hover);
    color: var(--secondary);
    font-size: 11px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .chip i {
    font-style: normal;
    color: var(--tertiary);
  }

  .actions {
    display: flex;
    gap: 4px;
    margin-top: 8px;
    opacity: 0.55;
    transition: opacity 0.15s;
  }

  .turn:hover .actions {
    opacity: 1;
  }

  .actions button {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 6px;
    font-size: 11px;
    color: var(--secondary);
  }

  .actions button:hover {
    background: var(--hover);
    color: var(--text);
  }

  .writing {
    display: flex;
    gap: 4px;
    padding: 8px 2px;
  }

  .writing span {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    animation: blink 1.2s infinite ease-in-out;
  }

  .writing span:nth-child(2) {
    animation-delay: 0.2s;
  }

  .writing span:nth-child(3) {
    animation-delay: 0.4s;
  }

  @keyframes blink {
    0%,
    80%,
    100% {
      opacity: 0.25;
    }
    40% {
      opacity: 1;
    }
  }

  .hint {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    max-width: 340px;
    margin: 12% auto 0;
    color: var(--secondary);
    font-size: 12.5px;
    text-align: center;
  }

  .hint p {
    margin: 0;
  }
</style>
