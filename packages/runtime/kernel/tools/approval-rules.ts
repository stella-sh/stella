import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  actionCardRuleKey,
  actionCardTaskKey,
  approvalRuleOf,
  type ActionCard,
  type ApprovalRule,
} from "@stella/contracts/action-cards";

/**
 * Approval rules the user saved from a card ("Always send to Ana", "Always: create issues in stella-sh/stella"), kept
 * on the computer whose tasks asked, plus this-task grants held in memory until the task ends. A matching card is
 * allowed without asking and the chat names the rule. Payments never match: paying always takes the user's tap.
 */
export const APPROVAL_RULES_FILE = "approval-rules.json";
const MAX_RULES = 200;
const MAX_TASK_GRANTS = 500;

export const approvalRulesPath = (stellaDataDir: string): string => path.join(stellaDataDir, "state", APPROVAL_RULES_FILE);

export const readApprovalRules = (stellaDataDir: string | undefined): ApprovalRule[] => {
  if (!stellaDataDir) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(approvalRulesPath(stellaDataDir), "utf8")) as { rules?: unknown };
    return Array.isArray(parsed.rules)
      ? parsed.rules.filter((rule): rule is ApprovalRule => !!rule && typeof rule === "object" && typeof (rule as ApprovalRule).key === "string" && typeof (rule as ApprovalRule).id === "string")
      : [];
  } catch {
    return [];
  }
};

export const writeApprovalRules = (stellaDataDir: string, rules: readonly ApprovalRule[]): void => {
  const file = approvalRulesPath(stellaDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, rules: rules.slice(-MAX_RULES) }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
};

const taskGrants = (): Map<string, string> => {
  const holder = globalThis as { __stellaTaskGrants?: Map<string, string> };
  holder.__stellaTaskGrants ??= new Map();
  return holder.__stellaTaskGrants;
};

export type ApprovalMatch = Readonly<{ scope: "task" | "always"; label: string }>;

export const matchApproval = (card: ActionCard, options: { stellaDataDir?: string; taskId?: string }): ApprovalMatch | null => {
  if (card.type !== "send" && card.type !== "action") return null;
  const taskKey = actionCardTaskKey(card);
  if (options.taskId && taskKey) {
    const label = taskGrants().get(`${options.taskId}\u0000${taskKey}`);
    if (label) return { scope: "task", label };
  }
  const key = actionCardRuleKey(card);
  if (!key || !options.stellaDataDir) return null;
  const rules = readApprovalRules(options.stellaDataDir);
  const rule = rules.find((entry) => entry.key === key);
  if (!rule) return null;
  try {
    writeApprovalRules(
      options.stellaDataDir,
      rules.map((entry) => (entry.id === rule.id ? { ...entry, lastUsedAt: Date.now(), uses: (entry.uses ?? 0) + 1 } : entry)),
    );
  } catch {}
  return { scope: "always", label: rule.label };
};

export const grantApproval = (card: ActionCard, scope: "task" | "always", options: { stellaDataDir?: string; taskId?: string }): string | null => {
  if (scope === "task") {
    const taskKey = actionCardTaskKey(card);
    if (!options.taskId || !taskKey) return null;
    const label = card.type === "send" ? `Sends from ${card.account || card.app} for this task` : `${card.type === "action" ? card.rule || card.title : ""} for this task`;
    const grants = taskGrants();
    grants.set(`${options.taskId}\u0000${taskKey}`, label);
    while (grants.size > MAX_TASK_GRANTS) grants.delete(grants.keys().next().value!);
    return label;
  }
  if (!options.stellaDataDir) return null;
  const rule = approvalRuleOf(card, randomUUID(), Date.now());
  if (!rule) return null;
  const rules = readApprovalRules(options.stellaDataDir).filter((entry) => entry.key !== rule.key);
  writeApprovalRules(options.stellaDataDir, [...rules, rule]);
  return rule.label;
};