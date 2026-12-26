import path from "node:path";

/** Where a task's processes are recorded (runtime kernel/shared/task-processes.ts), for anything outside the runtime that needs it. */
export const TASK_PROCESS_OWNER_ENV = "STELLA_TASK_PROCESS_OWNER";
export const TASK_PROCESS_LEDGER_ENV = "STELLA_TASK_PROCESS_LEDGER";
export const LEDGER_DIRECTORY = "task-processes";
/** In a task's ledger: written when the task finishes, fails or is stopped, so other tasks' shells can tell it ended. */
export const TASK_ENDED_MARK = "ended";
/** In a task's ledger: the account it last started something for. */
export const TASK_ACCOUNT_NOTE = "account";

export const taskProcessOwnerName = (owner: string) => owner.replace(/[^A-Za-z0-9_.-]/g, "_");

export const taskProcessLedgerDir = (stellaDataDir: string, owner: string) =>
  path.join(path.resolve(stellaDataDir), LEDGER_DIRECTORY, taskProcessOwnerName(owner));
