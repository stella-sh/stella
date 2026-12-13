import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { PlanUsage, PlanWindow } from "@stella/contracts/plan-usage";

const names = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini" };
const periodName = { week: "week", day: "day", "5h": "5h window", session: "session" };
const prefix = "Plan usage of this task";
const accountKey = (p: PlanUsage) => `${p.provider}:${p.account?.slice(0, 8) ?? ""}`;
const valid = (w?: PlanWindow): w is PlanWindow => !!w && Number.isFinite(w.left) && w.left >= 0 && w.left <= 100 && w.sampledAt > 0 && w.resetAt > w.sampledAt;
const percent = (n: number) => `${Number(n.toFixed(2))}%`;

type Counts = { fresh: number; read: number; output: number };
type Line = Counts & { model: string; plan: PlanUsage; first: number; last: number; calls: number };
type Rows = Map<string, Line>;

// Sequence all locally observed responses on the same login, across chats. Gaps in
// a task's sequence mean other work shared its allowance. Do not bill it for that.
const serials = new Map<string, number>();
function record(rows: Rows, entry: EntryRecord, live: boolean) {
  const msg = entry.model?.[0] as (AssistantMessage & { planUsage?: PlanUsage }) | undefined;
  if (msg?.role !== "assistant" || !msg.usage || !msg.planUsage) return;
  const plan = msg.planUsage;
  if (typeof plan.account !== "undefined" && typeof plan.account !== "string") return;
  const model = msg.responseModel || msg.model;
  if (!Object.hasOwn(names, plan.provider) || !/^[\w.:[\]/+-]{1,120}$/.test(model)) return;
  const { input, cacheWrite, cacheRead: read, output } = msg.usage;
  const fresh = input + cacheWrite;
  if (![fresh, read, output].every(n => Number.isSafeInteger(n) && n >= 0) || fresh + read + output === 0) return;
  const key = accountKey(plan);
  if (serials.size >= 256 && !serials.has(key)) serials.clear();
  const seq = live && plan.account ? (serials.get(key) ?? 0) + 1 : 0;
  if (seq) serials.set(key, seq);
  add(rows, { model, plan, fresh, read, output, first: seq, last: seq, calls: 1 });
}

function add(rows: Rows, line: Line) {
  const key = `${accountKey(line.plan)}:${line.model}`;
  const old = rows.get(key);
  if (!old) {
    rows.set(key, { ...line, plan: { ...line.plan } });
    return;
  }
  old.fresh += line.fresh;
  old.read += line.read;
  old.output += line.output;
  old.calls += line.calls;
  old.first = Math.min(old.first, line.first);
  old.last = Math.max(old.last, line.last);
  if (line.plan.tier) old.plan.tier = line.plan.tier;
  const samples = [old.plan.before, old.plan.after, line.plan.before, line.plan.after].filter(valid).sort((a, b) => a.sampledAt - b.sampledAt);
  if (samples.length) {
    old.plan.before = samples[0]!;
    old.plan.after = samples.at(-1)!;
  }
}

function allowance(lines: Line[]): string {
  const samples = lines.flatMap(({ plan }) => [plan.before, plan.after]).filter(valid).sort((a, b) => a.sampledAt - b.sampledAt);
  const first = samples[0];
  const last = samples.at(-1);
  const now = Date.now();
  if (!first || !last || last.resetAt <= now || now - last.sampledAt > 5 * 60_000) return "";
  const period = periodName[last.period];
  const start = Math.min(...lines.map(x => x.first));
  const end = Math.max(...lines.map(x => x.last));
  const exclusive = start > 0 && end - start + 1 === lines.reduce((n, x) => n + x.calls, 0);
  // Providers round readings and may include activity outside Stella. Do not report
  // an unchanged reading as zero consumption, or subtract across a reset.
  const spent = first.left - last.left;
  const comparable = first.period === last.period && first.resetAt === last.resetAt && first.sampledAt < last.sampledAt;
  const change = exclusive && comparable && spent >= 0.005 ? `≈ ${percent(spent)} of the ${period} (from account change), ` : "";
  return `, ${change}${percent(last.left)} of ${period} left at last reading`;
}

function format(rows: Rows, helpers: number): string | undefined {
  const plans = new Map<string, Line[]>();
  for (const line of rows.values()) {
    const key = accountKey(line.plan);
    const group = plans.get(key) ?? [];
    group.push(line);
    plans.set(key, group);
  }
  const parts: string[] = [];
  for (const lines of plans.values()) {
    const plan = lines[0]!.plan;
    const tier = plan.tier && /^[a-zA-Z0-9 +.-]{1,32}$/.test(plan.tier) ? ` ${plan.tier}` : "";
    const account = plan.account && /^[a-f0-9]{8,}$/i.test(plan.account) ? ` #${plan.account.slice(0, 8)}` : "";
    const models = lines.map(({ model, fresh, read, output }) =>
      `${model}: ${fresh + read + output} tokens (${fresh} new input, ${read} cache reads, ${output} output)`);
    parts.push(`${names[plan.provider]}${tier}${account}, ${models.join(", ")}${allowance(lines)}`);
  }
  if (!parts.length) return undefined;
  const children = helpers ? ` and ${helpers} subtask${helpers === 1 ? "" : "s"}` : "";
  return `${prefix}${children}: ${parts.join("; ")}.`;
}

// A placed helper can run on another host. Its final report is the only shared
// record; retain typed counters, never re-inject a helper's arbitrary prose or
// carry a stale remote window into the parent's report. A retry replaces the
// same helper's cumulative receipt rather than adding its work a second time.
export type RemoteUsage = { helpers: number; lines: Line[] };
export function remoteUsageOf(report: string): RemoteUsage | undefined {
  const text = report.slice(-8192).split("\n").findLast(line => line.startsWith(prefix));
  const match = text && /^Plan usage of this task(?: and (\d{1,4}) subtasks?)?: (.+)\.$/.exec(text);
  if (!match) return undefined;
  const lines: Line[] = [];
  for (const group of match[2]!.split("; ")) {
    const header = /^(Claude|ChatGPT|Gemini)(?: ([a-zA-Z0-9 +.-]{1,32}))?(?: #([a-f0-9]{8}))?, /.exec(group);
    if (!header) return undefined;
    const provider = header[1]!.toLowerCase() as PlanUsage["provider"];
    const plan: PlanUsage = { provider, ...(header[2] && { tier: header[2] }), ...(header[3] && { account: header[3] }) };
    const counters = /(?:^|, )([\w.:[\]/+-]{1,120}): (\d{1,14}) tokens \((\d{1,14}) new input, (\d{1,14}) cache reads, (\d{1,14}) output\)/g;
    for (const m of group.slice(header[0].length).matchAll(counters)) {
      const fresh = Number(m[3]);
      const read = Number(m[4]);
      const output = Number(m[5]);
      if (fresh + read + output !== Number(m[2])) return undefined;
      lines.push({ model: m[1]!, plan: { ...plan }, fresh, read, output, first: 0, last: 0, calls: 0 });
    }
  }
  return lines.length ? { helpers: Number(match[1] ?? 0), lines } : undefined;
}
type Child = { conversationId: number; remote?: true; remoteUsage?: RemoteUsage };
type Children = (harness: Harness, id: ConversationId, context: Context) => Promise<Child[]>;

/** Keep only totals and window endpoints, never transcripts. Observing committed
 * entries excludes partials, discarded retries and reporter replays. */
export function taskPlanUsage(children: Children) {
  const receipts = new Map<ConversationId, Rows>();
  const complete = new Set<ConversationId>();
  const revisions = new Map<ConversationId, number>();
  const observe = (harness: Harness) => {
    harness.observeCommits({
      advance({ changes }) {
        for (const change of changes) {
          if (change.type === "conversation") complete.add(change.value.id);
          if (change.type !== "entry") continue;
          const id = change.value.conversationId;
          if (!complete.has(id)) revisions.set(id, (revisions.get(id) ?? 0) + 1);
          if (!(change.value.model?.[0] as { planUsage?: unknown } | undefined)?.planUsage) continue;
          const rows = receipts.get(id) ?? new Map();
          record(rows, change.value, true);
          if (rows.size) receipts.set(id, rows);
        }
      },
      end() {
        revisions.clear();
        complete.clear();
        receipts.clear();
      },
    });
  };

  async function note(harness: Harness, root: ConversationId, context: Context): Promise<string | undefined> {
    const rows: Rows = new Map();
    const pending = new Set([root]);
    let remoteHelpers = 0;
    let expired = false;
    const collect = async () => {
      for (const id of pending) {
        if (expired || pending.size > 512) return undefined;
        // Only after reopening a chat. Rebuild from the original receipts, never
        // from the login currently selected or from a provider name (BYOK).
        if (!complete.has(id)) {
          const conversation = await harness.conversation(id, context);
          if (!conversation) continue;
          const prior: Rows = new Map();
          const revision = revisions.get(id);
          let cursor: Cursor | undefined;
          do {
            if (expired) return undefined;
            const page = await conversation.entries({}, 32, cursor, context);
            for (const entry of page.items) record(prior, entry, false);
            cursor = page.next;
          } while (cursor !== undefined);
          // A wake raced the read: leave the live accumulator alone, retry on the next report.
          if (expired || revision !== revisions.get(id)) return undefined;
          revisions.delete(id);
          receipts.set(id, prior);
          complete.add(id);
        }
        for (const line of receipts.get(id)?.values() ?? []) add(rows, line);
        for (const agent of await children(harness, id, context)) {
          if (agent.remote && agent.remoteUsage) {
            for (const line of agent.remoteUsage.lines) add(rows, line);
            remoteHelpers += 1 + agent.remoteUsage.helpers;
          } else if (!agent.remote && agent.conversationId >= 0) pending.add(agent.conversationId as ConversationId);
        }
      }
      return format(rows, pending.size - 1 + remoteHelpers);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([collect(), new Promise<undefined>(resolve => {
        timer = setTimeout(() => { expired = true; resolve(undefined); }, 100);
      })]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  return { observe, note };
}
