export const DEV_HARNESS_ENV = "STELLA_DEV_HARNESS";
export const DRAFT_COPY_ENV = "STELLA_DRAFT_COPY";
export const DRAFT_AI_ENV = "STELLA_DRAFT_AI";
export const STAND_IN_SCRIPT_ENV = "STELLA_STAND_IN_SCRIPT";
export const STAND_IN_SCRIPT_PARTS = ["stand-in.json"] as const;
export const STAND_IN_LOG_PREFIX = "[stand-in]";

export type StandInTool = { name: string; args?: Record<string, unknown> };
/**
 * `failure` ends the turn the way the engine reports a failed one (Antigravity: its own "⚠ <failure>" line).
 * `delayMs`: the Antigravity stand-in keeps thinking that long before the step (a model thinking for minutes), so a
 * proof can send, stop or fail while the model call is still open.
 */
export type StandInStep = { text?: string; thinking?: string; tools?: StandInTool[]; failure?: string; delayMs?: number };
export type StandInRule = { when?: string; system?: string; steps: StandInStep[] };
/** `tier` is the Google plan id the stand-in reports from session/new, e.g. `g1-ultra-tier`. */
export type StandInAntigravity = { models?: string[]; exhausted?: string[]; tier?: string };
/** The Claude plan the stand-in login reports (`subscriptionType`, `seatTier`); Max when absent. */
export type StandInClaude = { plan?: string; seatTier?: string };
export type StandInScript = { rules: StandInRule[]; fallback?: string; antigravity?: StandInAntigravity; claude?: StandInClaude };

type Env = Record<string, string | undefined>;

export const isStandInActive = (env: Env): boolean =>
  env[DEV_HARNESS_ENV] === "1" && env[DRAFT_COPY_ENV] === "1" && env[DRAFT_AI_ENV] === "stand-in";

export const standInRefusedMessage = (what: string): string =>
  `This copy's AI is the stand-in, which answers from its script and reaches no real provider: ${what} isn't available here (start the copy with --ai real to use it).`;

const asStep = (value: unknown): StandInStep | null => {
  if (!value || typeof value !== "object") return null;
  const step = value as Record<string, unknown>;
  const tools = Array.isArray(step.tools)
    ? step.tools.flatMap((tool): StandInTool[] => {
        if (!tool || typeof tool !== "object" || typeof (tool as { name?: unknown }).name !== "string") return [];
        const args = (tool as { args?: unknown }).args;
        return [{ name: (tool as { name: string }).name, ...(args && typeof args === "object" ? { args: args as Record<string, unknown> } : {}) }];
      })
    : [];
  return {
    ...(typeof step.text === "string" ? { text: step.text } : {}),
    ...(typeof step.thinking === "string" ? { thinking: step.thinking } : {}),
    ...(tools.length ? { tools } : {}),
    ...(typeof step.failure === "string" && step.failure ? { failure: step.failure } : {}),
    ...(typeof step.delayMs === "number" && Number.isFinite(step.delayMs) && step.delayMs > 0 ? { delayMs: step.delayMs } : {}),
  };
};

export const parseStandInScript = (text: string): StandInScript | null => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const raw = value as { rules?: unknown; fallback?: unknown; antigravity?: unknown; claude?: unknown };
  const rules = (Array.isArray(raw.rules) ? raw.rules : []).flatMap((rule): StandInRule[] => {
    if (!rule || typeof rule !== "object") return [];
    const r = rule as Record<string, unknown>;
    const steps = (Array.isArray(r.steps) ? r.steps : []).map(asStep).filter((step): step is StandInStep => step !== null);
    return [{ ...(typeof r.when === "string" ? { when: r.when } : {}), ...(typeof r.system === "string" ? { system: r.system } : {}), steps }];
  });
  const strings = (list: unknown): string[] | undefined =>
    Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : undefined;
  const plan = raw.antigravity && typeof raw.antigravity === "object" ? (raw.antigravity as Record<string, unknown>) : undefined;
  const models = strings(plan?.models);
  const exhausted = strings(plan?.exhausted);
  const tier = typeof plan?.tier === "string" && plan.tier ? plan.tier : undefined;
  const claudeRaw = raw.claude && typeof raw.claude === "object" ? (raw.claude as Record<string, unknown>) : undefined;
  const claude: StandInClaude | undefined = claudeRaw && {
    ...(typeof claudeRaw.plan === "string" && claudeRaw.plan ? { plan: claudeRaw.plan } : {}),
    ...(typeof claudeRaw.seatTier === "string" && claudeRaw.seatTier ? { seatTier: claudeRaw.seatTier } : {}),
  };
  return {
    rules,
    ...(typeof raw.fallback === "string" ? { fallback: raw.fallback } : {}),
    ...(plan ? { antigravity: { ...(models ? { models } : {}), ...(exhausted ? { exhausted } : {}), ...(tier ? { tier } : {}) } } : {}),
    ...(claude ? { claude } : {}),
  };
};

const matches = (pattern: string | undefined, text: string): boolean => {
  if (pattern === undefined || pattern === "") return true;
  const regex = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (regex) {
    try {
      return new RegExp(regex[1]!, regex[2]).test(text);
    } catch {
      return false;
    }
  }
  return text.toLowerCase().includes(pattern.toLowerCase());
};

const fill = (value: unknown, vars: { trigger: string; result: string; starter: string }): unknown => {
  if (typeof value === "string") {
    return value.replaceAll("{{trigger}}", vars.trigger).replaceAll("{{result}}", vars.result).replaceAll("{{starter}}", vars.starter);
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, vars));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, vars)]));
  return value;
};

export type StandInAnswer = {
  step: StandInStep;
  rule: number | null;
};

export const standInAnswer = (args: {
  script: StandInScript | null;
  trigger: string;
  system?: string;
  stepIndex: number;
  result?: string;
}): StandInAnswer => {
  const starter = /started you; its thread_id is ([\w-]+)/.exec(args.system ?? "")?.[1] ?? "stella";
  const vars = { trigger: args.trigger, result: args.result ?? "", starter };
  const rules = args.script?.rules ?? [];
  const index = rules.findIndex((rule) => matches(rule.when, args.trigger) && matches(rule.system, args.system ?? ""));
  const rule = index >= 0 ? rules[index]! : null;
  const step = rule?.steps[args.stepIndex];
  if (rule && step) return { step: fill(step, vars) as StandInStep, rule: index };
  if (rule && args.stepIndex > 0) return { step: { text: String(fill(args.script?.fallback ?? "Done.", vars)) }, rule: index };
  const fallback = args.script?.fallback ?? `Stand-in reply: no scripted rule matched "${args.trigger.replace(/\s+/g, " ").slice(0, 120)}".`;
  return { step: { text: String(fill(fallback, vars)) }, rule: null };
};
