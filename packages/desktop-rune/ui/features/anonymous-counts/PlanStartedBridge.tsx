import { useEffect, useRef } from "react";
import { payingPlanOf } from "@stella/contracts/telemetry/anonymous-counts";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { recordAnonymousCountNow } from "./record-anonymous-count";

/** A one-way hash of the account's ID, so the counts can tell accounts apart here without keeping the ID. */
const accountHash = async (subject: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`stella-plan-started:${subject}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * Hands the signed-in account's billing, as the app already reads it (`billing.status`), to the anonymous counts,
 * which count `plan_started` once per install: what it pays for and whether this install saw it start paying.
 */
function AccountPlanBridge({ subject }: { subject: string }) {
  const status = useBackendValue("billing.status", {});
  const plan = status && !status.isAnonymous ? payingPlanOf(status) : undefined;
  const sent = useRef<string | null>(null);

  useEffect(() => {
    if (plan === undefined) return;
    const key = plan ?? "none";
    if (sent.current === key) return;
    let cancelled = false;
    void accountHash(subject).then(async (account) => {
      if (cancelled) return;
      if (await recordAnonymousCountNow({ type: "billing_seen", account, plan })) sent.current = key;
    });
    return () => {
      cancelled = true;
    };
  }, [plan, subject]);

  return null;
}

export function PlanStartedBridge() {
  const mode = useCloudConversationSession();
  const subject = mode.ownerSubject;
  if (!mode.isCloudConversationReady || !subject || mode.accountUser?.isAnonymous) return null;
  return <AccountPlanBridge key={`${subject}:${mode.identityRevision}`} subject={subject} />;
}
