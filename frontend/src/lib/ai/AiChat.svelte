<script lang="ts">
  // The chat view of the AI panel: the answers to read (AiReader), a box to write in, and the
  // agent's questions as buttons. The agent itself runs in the terminal behind it: what is typed
  // here is sent there, and its screen is read for permission prompts and the "working" line.
  import { onMount, tick } from "svelte";
  import Icon from "../Icon.svelte";
  import { kbd } from "../platform";
  import AiReader from "./AiReader.svelte";
  import { findPrompt, workingLine, type Prompt } from "./prompt";
  import { agentLabel, askAi, sendChat, sendKeys, screenLines, startDefaultAgent, term } from "./terminal.svelte";

  let text = $state("");
  let box = $state<HTMLTextAreaElement>();
  let answering = $state(false); // the reading area's last answer isn't finished
  let prompt = $state<Prompt | null>(null);
  let working = $state<string | null>(null);

  const busy = $derived(!!working || answering);

  // Read the terminal's screen a few times a second (cheap: the last lines of xterm's buffer).
  onMount(() => {
    const timer = setInterval(() => {
      const lines = screenLines();
      prompt = findPrompt(lines);
      working = prompt ? null : workingLine(lines);
    }, 400);
    return () => clearInterval(timer);
  });

  // focusTerminal() lands here while the chat is shown.
  $effect(() => {
    void term.chatFocus;
    box?.focus();
  });

  // A question to finish here (My own question…, Ask AI About This Page): its text in the box,
  // PhDF's context as a chip above it.
  let context = $state("");
  $effect(() => {
    const d = term.draft;
    if (!d) return;
    context = d.context;
    text = d.text ? d.text + " " : "";
    term.draft = null;
    tick().then(() => {
      grow();
      box?.focus();
      box?.setSelectionRange(text.length, text.length);
    });
  });

  async function send() {
    const message = text.trim();
    if (!message && !context) return;
    const withContext = context;
    text = "";
    context = "";
    await tick();
    grow();
    if (withContext) await askAi(`${withContext}\n\n${message}`, true, term.docFolder, term.paneId);
    else await sendChat(message);
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && busy) {
      e.preventDefault();
      sendKeys("\x1b");
    }
  }

  /** The box grows with its text, up to a third of the panel. */
  function grow() {
    if (!box) return;
    box.style.height = "auto";
    box.style.height = Math.min(box.scrollHeight, 200) + "px";
  }

  function choose(key: string) {
    sendKeys(key);
    prompt = null;
    box?.focus();
  }
</script>

<div class="chat">
  <div class="answers"><AiReader bind:busy={answering} /></div>
  <div class="bottom">
    {#if prompt}
      <div class="ask" role="group" aria-label="The agent asks">
        <p>{prompt.question || `${agentLabel(term.ai)} asks:`}</p>
        <div class="choices">
          {#each prompt.choices as c}
            <button class:main={c.selected} onclick={() => choose(c.key)}>{c.label}</button>
          {/each}
          <button class="plain" title="Esc" onclick={() => choose("\x1b")}>Cancel</button>
          <button class="plain" onclick={() => (term.view = "terminal")}>Terminal</button>
        </div>
      </div>
    {:else if working}
      <div class="status"><span class="dot"></span>{working}</div>
    {/if}
    {#if !term.ai && term.agent}
      <div class="start">
        <button onclick={startDefaultAgent}><Icon name="sparkle" size={13} /> Start {agentLabel(term.agent)}</button>
        <span>or just write: it starts by itself.</span>
      </div>
    {/if}
    {#if context}
      <div class="context" title={context}>
        <Icon name="doc" size={12} />
        <span>{context.split("\n")[0]}</span>
        <button title="Send without this context" aria-label="Remove the context" onclick={() => (context = "")}><Icon name="close" size={10} /></button>
      </div>
    {/if}
    <div class="composer">
      <textarea
        bind:this={box}
        bind:value={text}
        rows="1"
        placeholder={term.ai ? `Message ${agentLabel(term.ai)}…` : "Ask about this document…"}
        onkeydown={onKey}
        oninput={grow}
      ></textarea>
      {#if busy}
        <button class="send stop" title="Stop (Esc)" aria-label="Stop" onclick={() => sendKeys("\x1b")}><span></span></button>
      {:else}
        <button class="send" title={kbd("Send (Enter; Shift+Enter: new line)")} aria-label="Send" disabled={!text.trim() && !context} onclick={send}>
          <Icon name="up" size={14} />
        </button>
      {/if}
    </div>
  </div>
</div>

<style>
  .chat {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .answers {
    flex: 1;
    min-height: 0;
  }

  .bottom {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px 10px 10px;
  }

  .ask {
    padding: 8px 10px;
    border-radius: 12px;
    background: var(--popover-solid);
    box-shadow:
      0 0 0 0.5px var(--separator),
      0 4px 14px rgb(0 0 0 / 0.12);
    font-size: 12.5px;
  }

  .ask p {
    margin: 0 0 6px;
    font-weight: 600;
  }

  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .choices button {
    max-width: 100%;
    padding: 3px 10px;
    border-radius: 8px;
    background: var(--hover);
    text-align: left;
  }

  .choices button.main {
    background: var(--accent);
    color: var(--accent-text);
  }

  .choices button.plain {
    background: none;
    color: var(--secondary);
  }

  .choices button:hover {
    filter: brightness(1.08);
  }

  .status {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0 4px;
    overflow: hidden;
    color: var(--secondary);
    font-size: 11.5px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    animation: pulse 1.2s infinite ease-in-out;
  }

  @keyframes pulse {
    50% {
      opacity: 0.3;
    }
  }

  .start {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--secondary);
  }

  .start button {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
  }

  .context {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 6px 3px 10px;
    border-radius: 9px;
    background: var(--hover);
    color: var(--secondary);
    font-size: 11.5px;
  }

  .context span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .context button {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: 5px;
  }

  .context button:hover {
    background: var(--surface);
  }

  .composer {
    display: flex;
    align-items: flex-end;
    gap: 6px;
    padding: 6px 6px 6px 12px;
    border-radius: 14px;
    background: var(--field, var(--hover));
    box-shadow: 0 0 0 0.5px var(--separator);
  }

  .composer:focus-within {
    box-shadow: 0 0 0 1.5px var(--accent);
  }

  textarea {
    flex: 1;
    min-height: 22px;
    max-height: 200px;
    padding: 3px 0;
    border: none;
    outline: none;
    resize: none;
    background: none;
    color: var(--text);
    font: 13.5px/1.45 var(--font);
  }

  .send {
    flex: none;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-text);
  }

  .send:disabled {
    opacity: 0.35;
  }

  .send.stop span {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: currentColor;
  }
</style>
