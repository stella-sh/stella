import { promises as fs } from "fs";
import {
  type BrowserWindow,
  dialog,
  type MessageBoxOptions,
} from "../../host/platform/index.ts";
import path from "path";
import {
  ensurePrivateDir,
  writePrivateFile,
} from "@stella/node-shared/shared/private-fs";
import type { WindowManagerTarget } from "@stella/node-shared/lifecycle-targets";
import { t } from "./i18n-service.js";
import { visibleDialogParent } from "../windows/dialog-parent.js";
import type { Caller } from "../api/define.js";

const SECURITY_POLICY_VERSION = 2;
const SECURITY_APPROVAL_PREFIX = "v1:";

type PersistedSecurityPolicy = {
  approved?: unknown;
};

export class SecurityPolicyService {
  private securityPolicyPath: string | null = null;
  private readonly trustedPrivilegedActions = new Set<string>();

  constructor(
    private readonly options: {
      windowManagerTarget: WindowManagerTarget<BrowserWindow>;
    },
  ) {}

  setSecurityPolicyPath(policyPath: string) {
    this.securityPolicyPath = policyPath;
  }

  async loadPolicy() {
    this.clearAll();
    if (!this.securityPolicyPath) return;
    try {
      const raw = await fs.readFile(this.securityPolicyPath, "utf-8");
      const parsed = JSON.parse(raw) as PersistedSecurityPolicy;
      const approved = Array.isArray(parsed?.approved) ? parsed.approved : [];
      for (const entry of approved) {
        if (
          typeof entry === "string" &&
          entry.startsWith(SECURITY_APPROVAL_PREFIX)
        ) {
          this.trustedPrivilegedActions.add(entry);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        console.debug(
          "[security-policy] No persisted policy yet, treating as no approvals",
        );
        return;
      }
      console.debug(
        "[security-policy] Policy file invalid, treating as no approvals:",
        err,
      );
    }
  }

  private async persistPolicy() {
    if (!this.securityPolicyPath) return;
    try {
      await ensurePrivateDir(path.dirname(this.securityPolicyPath));
      await writePrivateFile(
        this.securityPolicyPath,
        JSON.stringify(
          {
            version: SECURITY_POLICY_VERSION,
            approved: [...this.trustedPrivilegedActions].sort(),
          },
          null,
          2,
        ),
      );
    } catch (err) {
      console.debug(
        "[security-policy] Failed to persist policy (best-effort):",
        err,
      );
    }
  }

  async ensureApproval(
    action: string,
    message: string,
    detail: string,
    caller?: Caller,
  ) {
    const key = `${SECURITY_APPROVAL_PREFIX}${action}`;
    if (this.trustedPrivilegedActions.has(key)) {
      return true;
    }

    const windowManager = this.options.windowManagerTarget.getWindowManager();
    const ownerWindow = visibleDialogParent(
      caller?.sender,
      windowManager?.getFullWindow(),
    );

    const dialogOptions: MessageBoxOptions = {
      type: "warning",
      title: t("desktop.security.confirmationTitle"),
      message,
      detail,
      buttons: [t("desktop.security.allow"), t("desktop.security.deny")],
      defaultId: 0,
      cancelId: 1,
      checkboxLabel: t("desktop.security.rememberDecision"),
      checkboxChecked: true,
    };

    const choice = ownerWindow
      ? await dialog.showMessageBox(ownerWindow, dialogOptions)
      : await dialog.showMessageBox(dialogOptions);

    if (choice.response !== 0) {
      return false;
    }

    if (choice.checkboxChecked) {
      this.trustedPrivilegedActions.add(key);
      await this.persistPolicy();
    }

    return true;
  }

  clearAll() {
    this.trustedPrivilegedActions.clear();
  }
}
