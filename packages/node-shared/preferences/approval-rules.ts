import fs from "node:fs";
import path from "node:path";
import type { ApprovalRule } from "@stella/contracts/action-cards";

/**
 * Approval rules the user saved from a card ("Always send to Ana"), kept on the computer whose tasks asked. The
 * runtime matches cards against them; Settings lists and removes them.
 */
export const APPROVAL_RULES_FILE = "approval-rules.json";
const MAX_RULES = 200;

export const approvalRulesPath = (stellaDataDir: string): string => path.join(stellaDataDir, "state", APPROVAL_RULES_FILE);

export const readApprovalRules = (stellaDataDir: string | null | undefined): ApprovalRule[] => {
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

export const removeApprovalRule = (stellaDataDir: string, id: string): boolean => {
  const rules = readApprovalRules(stellaDataDir);
  const kept = rules.filter((rule) => rule.id !== id);
  if (kept.length === rules.length) return false;
  writeApprovalRules(stellaDataDir, kept);
  return true;
};