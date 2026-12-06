import { claudeSeatIsPremium, type ClaudeLoginPlan } from "./claude-plan.js";

export const ALWAYS_ON_PREFERENCE_KEY = "always_on";
export const ALWAYS_ON_CAPABILITY = "always-on";
export const REFLECTION_DESCRIPTION = "Reflection";

export type AlwaysOnChoice = "on" | "off";

export const alwaysOnChoiceOf = (value: unknown): AlwaysOnChoice | null =>
  value === "on" || value === "off" ? value : null;

export type TopTierPlan = "claude-max" | "chatgpt" | "google-ai-ultra";

export const TOP_TIER_PLAN_NAMES: Readonly<Record<TopTierPlan, string>> = {
  "claude-max": "Claude Max",
  chatgpt: "ChatGPT",
  "google-ai-ultra": "Google AI Ultra",
};

export const ALWAYS_ON_GATE_TEXT =
  "Always-on Stella needs Claude Max, a paid ChatGPT plan or Google AI Ultra connected to Stella.";

const lower = (value: string | null | undefined) => value?.trim().toLowerCase() || undefined;

/** Max (Claude Code reports Ultra as max) and premium Team or Enterprise seats. */
export const claudeIsTopTier = (login: ClaudeLoginPlan | null | undefined): boolean => {
  const plan = lower(login?.plan);
  if (plan === "max") return true;
  return (plan === "team" || plan === "enterprise") && claudeSeatIsPremium(login?.seatTier);
};

/** `chatgpt_plan_type` of a ChatGPT sign-in, as OpenAI's id token carries it under `https://api.openai.com/auth`. */
export const chatGptPlanTypeOfIdToken = (idToken: string | null | undefined): string | undefined => {
  const payload = idToken?.split(".")[1];
  if (!payload) return undefined;
  try {
    const json = JSON.parse(atob(payload.replace(/-/gu, "+").replace(/_/gu, "/").padEnd(Math.ceil(payload.length / 4) * 4, "="))) as {
      "https://api.openai.com/auth"?: { chatgpt_plan_type?: unknown };
    };
    const plan = json["https://api.openai.com/auth"]?.chatgpt_plan_type;
    return typeof plan === "string" && plan ? plan : undefined;
  } catch {
    return undefined;
  }
};

const UNPAID_CHATGPT_PLANS: ReadonlySet<string> = new Set(["free", "go", "guest"]);

/**
 * Whether a ChatGPT sign-in is on a paid plan: OpenAI's `chatgpt_plan_type` when its token carries it, else the tier
 * Stella read from the account's model list (`chatGptTierOfModels`). Unknown is not paid.
 */
export const chatGptIsPaid = (planType: string | null | undefined): boolean => {
  const plan = lower(planType);
  return plan !== undefined && !UNPAID_CHATGPT_PLANS.has(plan);
};

const chatGptModelKey = (id: string): string => id.trim().toLowerCase().replace(/\./gu, "-");

/** ChatGPT Free and Go list only Luna; any other model on the account's list means a paid plan. */
export const chatGptTierOfModels = (listed: readonly { id: string }[]): "paid" | "free" | undefined => {
  if (listed.length === 0) return undefined;
  return listed.some((model) => !chatGptModelKey(model.id).includes("luna")) ? "paid" : "free";
};

/** Always-on's ChatGPT models, best first. */
export const ALWAYS_ON_CHATGPT_MODELS: readonly string[] = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"];

/**
 * The first Always-on ChatGPT model the account lists that isn't out of usage, or null when none is left: Always-on
 * never moves to another plan or to Stella's own models.
 */
export const alwaysOnChatGptModel = (
  listed: readonly { id: string }[],
  outOfUsage: ReadonlySet<string> = new Set(),
): string | null => {
  const byKey = new Map(listed.map((model) => [chatGptModelKey(model.id), model.id]));
  for (const wanted of ALWAYS_ON_CHATGPT_MODELS) {
    const id = byKey.get(chatGptModelKey(wanted));
    if (id && !outOfUsage.has(chatGptModelKey(id))) return id;
  }
  return null;
};

export const chatGptModelUsageKey = chatGptModelKey;

export const CHATGPT_MODEL_OUT_OF_USAGE_MS = 12 * 60 * 60_000;

/** ChatGPT's usage-limit refusal, as Stella words it (contracts/chatgpt-siwc.ts). */
export const isChatGptUsageLimitText = (text: string | null | undefined): boolean =>
  /chatgpt usage limit|subscription_sharing_usage_limit_exceeded/iu.test(text ?? "");

/** Google's `paidTier.id` from Code Assist's loadCodeAssist, e.g. `g1-ultra-tier` (Ultra) or `g1-pro-tier` (AI Pro). */
export const googleIsTopTier = (paidTierId: string | null | undefined): boolean =>
  /(?:^|-)ultra(?:-|$)/u.test(lower(paidTierId) ?? "");

export const ALWAYS_ON_ENGINE_OF_PLAN: Readonly<Record<TopTierPlan, "claude-code" | "chatgpt" | "antigravity">> = {
  "claude-max": "claude-code",
  chatgpt: "chatgpt",
  "google-ai-ultra": "antigravity",
};

export const ALWAYS_ON_PLAN_ORDER: readonly TopTierPlan[] = ["claude-max", "chatgpt", "google-ai-ultra"];

export const ALWAYS_ON_ORCHESTRATOR_GUIDANCE = `Always-on Stella is on: the user wants open loops closed without being asked.
- When a conversation, email or event opens a loop (a refund, a flight, a bill, a shipment, a deadline, a reply they're waiting on), set up the AI-free watch or task that closes it in the same turn and say so in a few words ("I'll watch for the refund email"), instead of offering one. Remove it when the loop closes.
- Do cheap, reversible prep without asking: research, a reply drafted and left unsent, an update to a view or App they use. Spending, sending, posting, booking and deleting still wait for their tap.
- A finding that can wait goes in their next return brief. Reach them while they're away only when it can't (a flight moved today, money at risk), with the next step ready: the drafted reply, the rebooking options.
- "Reflection" is your own daily zoom-out task. Its report is for the return brief unless it says it is urgent; a report of just \`<no-reply/>\` means it found nothing to do.
For example: "my passport renewal should come in 6 weeks" → a Gmail watch for the State Department's mail plus a task in 6 weeks that checks the status page if nothing came. "Still no refund from Delta" → a watch for Delta's refund email, and a follow-up drafted for the user to send if nothing arrives in 10 days.`;

export type ReflectionOutcome = {
  kind: "app" | "draft";
  ref: string;
  madeAt?: number;
  opens?: number;
  lastOpenedAt?: number;
  deletedAt?: number;
  appliedAt?: number;
  undoneAt?: number;
};

const day = (ms: number | undefined, timeZone: string | undefined) =>
  ms === undefined ? undefined : new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });

export const reflectionOutcomeLine = (outcome: ReflectionOutcome, timeZone?: string): string => {
  const parts: string[] = [];
  if (outcome.kind === "app") {
    parts.push(outcome.opens ? `opened ${outcome.opens}×, last ${day(outcome.lastOpenedAt, timeZone)}` : "never opened");
    if (outcome.deletedAt !== undefined) parts.push(`deleted ${day(outcome.deletedAt, timeZone)}`);
  } else {
    if (outcome.appliedAt !== undefined) parts.push(`applied ${day(outcome.appliedAt, timeZone)}`);
    if (outcome.undoneAt !== undefined) parts.push(`undone ${day(outcome.undoneAt, timeZone)}`);
    if (parts.length === 0) parts.push("not applied");
  }
  const made = outcome.madeAt === undefined ? "" : ` (made ${day(outcome.madeAt, timeZone)})`;
  return `- ${outcome.kind === "app" ? "App" : "Stella change"} ${outcome.ref}${made}: ${parts.join(", ")}`;
};

export type ReflectionBriefInput = {
  lastRanAt?: number;
  outcomes: readonly ReflectionOutcome[];
  timeZone?: string;
};

export const reflectionBrief = (input: ReflectionBriefInput): string => {
  const since = input.lastRanAt === undefined ? "ever" : `since ${day(input.lastRanAt, input.timeZone)}`;
  const outcomes = input.outcomes.length
    ? input.outcomes.map((outcome) => reflectionOutcomeLine(outcome, input.timeZone)).join("\n")
    : "- none recorded";
  return `Stella's daily reflection, started by Stella on her own while the user is away. Nobody is waiting on it, and the user sees nothing from it unless you decide they should.

Zoom out across the user's life and their recent days with Stella, and find the move, if any, that would help before they ask. On most days the right move is none: a day that ends with nothing is a good reflection.

Read, keeping it cheap (recent ranges and searches, never whole histories):
- ~/.stella/memories/main.md and the area files it lists that are current.
- The last few days of their conversation with Stella: \`history.read(-300, -1, { thread: "stella", kinds: ["user", "assistant"], maxChars: 400 })\`, then \`history.search(text, { thread: "stella", order: "newest" })\` for what you want to follow up. Look for what repeats (a chore asked for again, a site checked by hand, a correction they keep making) and loops left open (a refund, a delivery, a reply they're waiting on, a deadline).
- What's coming: their calendar and inbox for the next week, through the connectors they have.
- ~/.stella/memories/areas/stella-self-built.md (what Stella made for them on her own and how it landed), the outcome signals below, and \`schedule\` list for the watches and tasks already running.

Three levers, the first preferred:
1. Anticipate and prepare. Turn an open loop into an AI-free watch (\`schedule\` add with kind \`"watch"\`: \`on\` for Gmail or a webhook, or a check script on a page) with deliverTo \`"orchestrator"\`, so it wakes Stella only when the thing happens; a task (an AI run at each fire) only when the check needs judgment. Do cheap, reversible prep: research, a reply drafted and left unsent, a staged decision, an update to an App they already use.
2. Build a personal Stella App (a view with kind "app") only when they keep coming back to the same job and need a place to do it. Never a dashboard, overview or hub they didn't ask for.
3. Change Stella itself for this user, at any layer, following the modify-stella skill: a site they keep having Stella check through the browser becomes a native code tool on its real API; dictation learns the names and words they keep correcting; a host hook (a folder that starts work when a file lands, a global shortcut for a daily action, hiding personal chats and notifications while they share their screen); a chat renderer for a file type they keep dropping; one quiet signal in the shell. A finished change goes in with Undo, by itself under Automatic updates or on their Update; give it a one-line reason.

For example:
- They asked "did the Delta refund come through?" twice this week: a Gmail watch for Delta's refund mail, and nothing to tell them today.
- Every Sunday they paste the week's grocery list into chat: a Groceries App with their usual items, mentioned in one line.
- Dictation keeps writing "Shawna" for their daughter Siobhan and they fix it each time: a draft adding their family's names to the dictation vocabulary.
- Nothing new since the last reflection, a quiet calendar, and the last App unopened for a week: do nothing.

Rules:
- Act only on evidence: something that has come up at least twice, or a real commitment ahead (a date, an email, an event). Never on a guess about what they might like.
- At most one new App or Stella change per reflection, and none while the last one is unused or was undone.
- Follow how earlier moves landed: never opened, deleted, undone or ignored means pull back in that direction and make nothing like it again; used and kept means more of what worked.
- Trust follows evidence: with thin memory and no record of things that landed, stick to watches and prep.
- Don't duplicate a watch, App or draft that exists; remove watches whose loop has closed.
- Never spend, send, post, book or delete as them; that waits for their tap.

Finish:
1. In ~/.stella/memories/areas/stella-self-built.md (create it with a one-line header if missing, and add it to main.md's Areas list), add one line per thing you made (date, what, the evidence, its App slug, watch name or draft name) and update the reaction on earlier lines from the signals.
2. send_message to "stella" with done: true. If you made nothing and nothing needs them before their next open, the message is exactly \`<no-reply/>\`. Otherwise one or two plain lines for the user's return brief: what you set up or prepared, and what waits on their tap. Start with "Urgent:" only when it can't wait for their next open (a deadline today, money at risk).

How Stella's own Apps and changes landed (${since}):
${outcomes}`;
};