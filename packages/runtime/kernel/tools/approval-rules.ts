import { randomUUID } from "node:crypto";
import {
  actionCardRuleKey,
  actionCardTaskKey,
  approvalRuleOf,
  actionCardScopes,
  type ActionCard,
} from "@stella/contracts/action-cards";
import { readApprovalRules, writeApprovalRules } from "@stella/node-shared/preferences/approval-rules.js";

/**
 * Matches send/action cards against the user's saved "Always" rules (stored by @stella/node-shared) and this-task
 * grants held in memory until the task ends. A matching card is allowed without asking and the chat names the rule.
 * Payments never match: paying always takes the user's tap.
 */
const MAX_TASK_GRANTS = 500;

const taskGrants = (): Map<string, string> => {
  const holder = globalThis as { __stellaTaskGrants?: Map<string, string> };
  holder.__stellaTaskGrants ??= new Map();
  return holder.__stellaTaskGrants;
};

export type ApprovalMatch = Readonly<{ scope: "task" | "always"; label: string }>;

export const matchApproval = (card: ActionCard, options: { stellaDataDir?: string; taskId?: string }): ApprovalMatch | null => {
  // Only what a card may be allowed for: never a payment, an email or anything that can't be undone, whatever was saved before.
  const scopes = actionCardScopes(card);
  if (scopes.length === 0) return null;
  const taskKey = actionCardTaskKey(card);
  if (options.taskId && taskKey) {
    const label = taskGrants().get(`${options.taskId}\u0000${taskKey}`);
    if (label) return { scope: "task", label };
  }
  const key = actionCardRuleKey(card);
  if (!scopes.includes("always") || !key || !options.stellaDataDir) return null;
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
  if (!actionCardScopes(card).includes(scope)) return null;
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