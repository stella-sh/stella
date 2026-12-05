import type { EventRecord, MessageRecord } from "@stella/contracts/local-chat";

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "the a this that build cache layout render engine window thread bridge commit frame budget memory process idle worker " +
  "message reply stream token module bundle bytecode compile runtime host scheduler react reconciler event queue timer " +
  "file folder path image preview card list row column scroll page older newer history search model plan task test " +
  "proof report measure faster smaller cleaner stable simple quick careful exact real native shared local remote cloud " +
  "user account sign view app tool command shell output input change update fix issue error warning check result value"
).split(" ");
const LANGS = ["ts", "tsx", "rust", "python", "bash", "json"];
const LINKS = ["https://docs.stella.sh/guide/views", "https://github.com/facebook/hermes", "https://react.dev/reference/react/useDeferredValue", "https://oxc.rs/docs/guide/usage/transformer", "https://example.com/report?id=42"];
const USER_PROMPTS = [
  "Can you check why the chat scroll jumps when a long reply lands?",
  "Summarise what changed in the engine since yesterday.",
  "Make the settings page load faster.",
  "What's using all the memory right now?",
  "Write a short plan for the release notes.",
  "Fix the build error in the views package.",
  "Open the report from this morning and compare the numbers.",
  "ok, ship it",
  "thanks!",
  "Why does the composer lose focus after sending?",
];
const FILES = [
  { name: "trace.json", mimeType: "application/json" },
  { name: "screenshot.png", mimeType: "image/png" },
  { name: "notes.md", mimeType: "text/markdown" },
  { name: "budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
];

const pick = <T,>(r: Rng, a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

function sentence(r: Rng): string {
  const n = int(r, 6, 18);
  const w: string[] = [];
  for (let i = 0; i < n; i++) {
    let word = pick(r, WORDS);
    const roll = r();
    if (roll < 0.04) word = `**${word}**`;
    else if (roll < 0.08) word = `\`${word}()\``;
    else if (roll < 0.1) word = `[${word}](${pick(r, LINKS)})`;
    w.push(word);
  }
  const s = w.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1) + (r() < 0.1 ? "?" : ".");
}

function paragraph(r: Rng): string {
  const n = int(r, 1, 5);
  const s: string[] = [];
  for (let i = 0; i < n; i++) s.push(sentence(r));
  return s.join(" ");
}

function codeBlock(r: Rng): string {
  const lang = pick(r, LANGS);
  const lines = int(r, 3, 22);
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    const a = pick(r, WORDS), b = pick(r, WORDS);
    if (lang === "python") out.push(`${"    ".repeat(i % 3)}${a}_${b} = ${b}(${int(r, 0, 99)})`);
    else if (lang === "bash") out.push(`${a} --${b} ${int(r, 0, 9)} | grep ${b}`);
    else if (lang === "json") out.push(`  "${a}_${b}": ${int(r, 0, 9999)},`);
    else if (lang === "rust") out.push(`${"    ".repeat(i % 3)}let ${a}_${b} = ${b}::${a}(${int(r, 0, 99)})?;`);
    else out.push(`${"  ".repeat(i % 3)}const ${a}${b.charAt(0).toUpperCase()}${b.slice(1)} = ${b}(${int(r, 0, 99)});`);
  }
  return "```" + lang + "\n" + out.join("\n") + "\n```";
}

function list(r: Rng, ordered: boolean): string {
  const n = int(r, 2, 7);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`${ordered ? `${i + 1}.` : "-"} ${sentence(r)}${r() < 0.15 ? `\n  - ${sentence(r)}` : ""}`);
  return out.join("\n");
}

function table(r: Rng): string {
  const cols = int(r, 2, 4);
  const rows = int(r, 2, 6);
  const head = Array.from({ length: cols }, () => pick(r, WORDS));
  const out = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (let i = 0; i < rows; i++) out.push(`| ${head.map(() => String(int(r, 0, 999))).join(" | ")} |`);
  return out.join("\n");
}

export function assistantMarkdown(r: Rng): string {
  const size = r();
  if (size < 0.25) return paragraph(r);
  const blocks = size < 0.7 ? int(r, 2, 4) : int(r, 4, 9);
  const out: string[] = [];
  for (let i = 0; i < blocks; i++) {
    const k = r();
    if (k < 0.4) out.push(paragraph(r));
    else if (k < 0.55) out.push(list(r, false));
    else if (k < 0.65) out.push(list(r, true));
    else if (k < 0.8) out.push(codeBlock(r));
    else if (k < 0.87) out.push(`### ${sentence(r).replace(/\.$/, "")}`);
    else if (k < 0.93) out.push(table(r));
    else out.push(`> ${sentence(r)}`);
  }
  return out.join("\n\n");
}

function userText(r: Rng): string {
  const k = r();
  if (k < 0.6) return pick(r, USER_PROMPTS);
  if (k < 0.9) return sentence(r);
  return `${pick(r, USER_PROMPTS)}\n\n${paragraph(r)}\n\n${paragraph(r)}`;
}

function toolEvents(r: Rng, ownerId: string, at: number, n: number): EventRecord[] {
  const out: EventRecord[] = [];
  for (let i = 0; i < n; i++) {
    const toolName = pick(r, ["Bash", "Read", "Grep", "web", "Edit"]);
    const toolCallId = `${ownerId}-call-${i}`;
    const args = toolName === "Bash" ? { command: `bun run ${pick(r, WORDS)}` } : toolName === "web" ? { query: sentence(r) } : { file_path: `/home/user/project/${pick(r, WORDS)}.ts` };
    out.push({ _id: `${toolCallId}-req`, timestamp: at + i * 2, type: "tool_request", payload: { toolName, toolCallId, args } });
    out.push({ _id: `${toolCallId}-res`, timestamp: at + i * 2 + 1, type: "tool_result", payload: { toolName, toolCallId, result: paragraph(r).slice(0, 400) } });
  }
  return out;
}

export function makeConversation(conversationId: string, count: number, seed: number, endAt: number): MessageRecord[] {
  const r = mulberry32(seed);
  const gaps: number[] = [];
  const kinds: ("user" | "assistant")[] = [];
  let lastUser = -1;
  for (let i = 0; i < count; i++) {
    const userTurn = i === 0 || (kinds[i - 1] === "assistant" && r() < 0.8) || (kinds[i - 1] === "user" && r() < 0.08);
    kinds.push(userTurn ? "user" : "assistant");
    const roll = r();
    gaps.push(userTurn ? (roll < 0.02 ? 86_400_000 * int(r, 1, 3) : roll < 0.15 ? 3_600_000 * int(r, 1, 8) : 60_000 * int(r, 1, 30)) : 1000 * int(r, 3, 90));
  }
  let at = endAt;
  const stamps = new Array<number>(count);
  for (let i = count - 1; i >= 0; i--) {
    stamps[i] = at;
    at -= gaps[i]!;
  }
  if (kinds[count - 1] !== "assistant") kinds[count - 1] = "assistant";
  const out: MessageRecord[] = [];
  for (let i = 0; i < count; i++) {
    const _id = `${conversationId}-m${String(i).padStart(5, "0")}`;
    const timestamp = stamps[i]!;
    if (kinds[i] === "user") {
      lastUser = i;
      const attachments = r() < 0.08
        ? Array.from({ length: int(r, 1, 3) }, (_, k) => {
            const f = pick(r, FILES);
            return { id: `${_id}-att${k}`, kind: "file", name: f.name, mimeType: f.mimeType, url: `file:///home/user/Downloads/${f.name}` };
          })
        : undefined;
      out.push({ _id, timestamp, sequence: i, type: "user_message", payload: { text: userText(r), ...(attachments ? { attachments } : {}) }, toolEvents: [] });
    } else {
      const owner = lastUser >= 0 ? out[lastUser]!._id : undefined;
      const tools = r() < 0.25 ? toolEvents(r, _id, timestamp - 5000, int(r, 1, 4)) : [];
      out.push({
        _id,
        timestamp,
        sequence: i,
        type: "assistant_message",
        payload: { text: assistantMarkdown(r), ...(owner ? { userMessageId: owner } : {}), metadata: { runtime: { responseTarget: { type: "user_turn" }, turnComplete: true } } },
        toolEvents: tools,
        ...(tools.length ? { toolEventSummary: { totalCount: tools.length, loadedCount: tools.length, truncated: false, detailLoaded: true } } : {}),
      });
    }
  }
  return out;
}

export const STREAM_SCRIPT = [
  "Here's what I found after reading the trace.\n\n",
  "The slow part is the **commit**, not the render: ",
  "each streamed token rebuilds the markdown tree for the whole reply.\n\n",
  "### What changes\n\n",
  "1. Parse only the tail block that grew.\n",
  "2. Keep finished blocks as stable React elements.\n",
  "3. Send one text op per token instead of a props update.\n\n",
  "```ts\nexport function appendTail(doc: Doc, chunk: string) {\n",
  "  const tail = doc.blocks.at(-1);\n",
  "  if (!tail || tail.closed) return doc.blocks.push(parse(chunk));\n",
  "  tail.source += chunk;\n  tail.node = parse(tail.source);\n}\n```\n\n",
  "| case | before | after |\n| --- | --- | --- |\n| short reply | 2.1 ms | 0.4 ms |\n| long reply | 18 ms | 0.9 ms |\n\n",
  "- Streaming stays at 30 Hz with room to spare.\n",
  "- See [the React docs](https://react.dev/reference/react/useDeferredValue) for the deferral rules.\n\n",
];