import type { SocialPerson, SocialReportReason, SocialReportTarget } from "@stella/contracts/backend/social";
import { SOCIAL_REPORT_REASONS } from "@stella/contracts/backend/social";
import type { useT } from "@/shared/i18n";
import { socialCall } from "../../../../desktop-rune/ui/features/messages/social-source";
import { phoneSheet } from "../ask";
import { errorText, notifySuccess } from "../kit";
import { firstName } from "./state";

type T = ReturnType<typeof useT>;

/** Report: a reason, then whether to block them too. The report keeps the message and a few around it for review. */
export async function report(target: SocialReportTarget, person: SocialPerson | undefined, t: T): Promise<void> {
  const reason = await phoneSheet({
    title: t("messages.phone.reportTitle"),
    message: t("messages.phone.reportBody"),
    actions: SOCIAL_REPORT_REASONS.map((r) => ({ id: r, label: t(`messages.phone.reason.${r}`) })),
    cancel: t("mobile.common.cancel"),
  });
  if (!reason) return;
  let block = false;
  if (person) {
    const also = await phoneSheet({
      title: t("messages.phone.alsoBlockTitle", { name: firstName(person.name) }),
      message: t("messages.phone.alsoBlockBody"),
      actions: [{ id: "block", label: t("messages.phone.reportAndBlock") }, { id: "report", label: t("messages.phone.reportOnly") }],
      destructive: "block",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (!also) return;
    block = also === "block";
  }
  try {
    await socialCall("social.report", { target, reason: reason as SocialReportReason, ...(block ? { block } : {}) });
    notifySuccess();
    void phoneSheet({ title: t("messages.phone.reportedTitle"), message: t("messages.phone.reportedBody"), actions: [], cancel: t("common.gotIt"), alert: true });
  } catch (e) {
    void phoneSheet({ title: t("messages.phone.failed"), message: errorText(e), actions: [], cancel: t("common.gotIt"), alert: true });
  }
}

export const reportMessage = (conversationId: string, seq: number, author: SocialPerson | undefined, t: T) => report({ kind: "message", conversationId, seq }, author, t);

export async function blockPerson(person: SocialPerson, t: T): Promise<void> {
  const sure = await phoneSheet({
    title: t("messages.phone.blockTitle", { name: firstName(person.name) }),
    message: t("messages.phone.blockBody"),
    actions: [{ id: "block", label: t("messages.phone.block") }],
    destructive: "block",
    cancel: t("mobile.common.cancel"),
    alert: true,
  });
  if (sure !== "block") return;
  try {
    await socialCall("social.block", { personId: person.id });
    notifySuccess();
  } catch (e) {
    void phoneSheet({ title: t("messages.phone.failed"), message: errorText(e), actions: [], cancel: t("common.gotIt"), alert: true });
  }
}