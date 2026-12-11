import { useCallback, useEffect } from "react";
import { setBackendAccount } from "@/platform/backend/backend-client";
import {
  refreshOwnerIdentity,
  useOwnerIdentity,
} from "@/platform/backend/use-owner-identity";
import { readActiveCloudConversationIdCache } from "@/features/cloud/cloud-conversation-cache";
import { cloudConversationCacheClient } from "@/features/cloud/cloud-conversation-cache-client";
import { authBootstrapStateFor, useAuthBootstrapState, useAuthState } from "../BackendAuthProvider";
import { getAuthSessionSnapshot } from "../services/auth-session";
import {
  resolveCloudConversationSession,
  type CloudConversationSessionGate,
} from "../lib/cloud-conversation-session";
import { useAuthSessionState } from "./use-auth-session-state";
import { reportCloudReadiness } from "@/features/cloud/cloud-readiness-timing";
import {
  forgetOwnerResume,
  isAccountScope,
  readOwnerGeneration,
  rememberOwnerGeneration,
} from "@/features/cloud/paused-account";

const backendAccountKey = (args: {
  bootstrapReady: boolean;
  isLoading: boolean;
  hasSession: boolean;
  isAuthenticated: boolean;
  subject: string | null;
  identityRevision: number;
}): string | null =>
  args.bootstrapReady && !args.isLoading && args.hasSession && args.isAuthenticated && args.subject
    ? `${args.subject}\u0000${args.identityRevision}`
    : null;

export function seedBackendAccountBeforeRender(): void {
  if (!window.desktop) return;
  const session = getAuthSessionSnapshot();
  if (session.isPending) return;
  const subject = (session.data as { user?: { id?: string | null } } | null)?.user?.id?.trim() || null;
  const hasSession = Boolean(session.data);
  const accountKey = backendAccountKey({
    bootstrapReady: authBootstrapStateFor(session).status === "ready",
    isLoading: false,
    hasSession,
    isAuthenticated: hasSession && subject !== null,
    subject,
    identityRevision: session.identityRevision,
  });
  setBackendAccount(accountKey, accountKey ? subject : null, !hasSession);
}

export function useCloudConversationSession() {
  const auth = useAuthState();
  const session = useAuthSessionState();
  const authBootstrap = useAuthBootstrapState();
  const expectedSubject = session.user?.id?.trim() || null;
  const ownerSubject = expectedSubject;
  const accountKey = backendAccountKey({
    bootstrapReady: authBootstrap.status === "ready",
    isLoading: session.isLoading,
    hasSession: session.hasSession,
    isAuthenticated: auth.isAuthenticated,
    subject: ownerSubject,
    identityRevision: session.identityRevision,
  });
  const shouldConfirmIdentity = accountKey !== null;
  useEffect(() => {
    if (session.isLoading) return;
    setBackendAccount(accountKey, accountKey ? ownerSubject : null, !session.hasSession);
  }, [accountKey, ownerSubject, session.isLoading, session.hasSession]);
  const { identity, error: ownerError } = useOwnerIdentity(
    accountKey,
    accountKey ? readActiveCloudConversationIdCache(session.cacheScope) : null,
  );
  const refreshMainConversation = useCallback(() => {
    if (accountKey) refreshOwnerIdentity(accountKey);
  }, [accountKey]);
  const identityConfirmed = Boolean(
    identity && ownerSubject && identity.ownerId === ownerSubject,
  );
  const sessionGate: CloudConversationSessionGate = {
    hasSession: session.hasSession,
    sessionIsLoading: session.isLoading,
    authIsAuthenticated: auth.isAuthenticated,
    authIsLoading: auth.isLoading,
    hasExpectedSubject: Boolean(expectedSubject),
    authBootstrapReady: authBootstrap.status === "ready",
    authBootstrapFailed: authBootstrap.status === "failed",
  };
  const confirmedOwnerGeneration = identityConfirmed
    ? (identity?.ownerGeneration ?? null)
    : null;
  const cachedOwnerRejected = ownerError?.reason === "account_resetting" || ownerError?.retryable === false;
  useEffect(() => {
    if (cachedOwnerRejected) {
      forgetOwnerResume(session.cacheScope);
    } else if (confirmedOwnerGeneration) {
      rememberOwnerGeneration(session.cacheScope, confirmedOwnerGeneration);
    }
  }, [cachedOwnerRejected, confirmedOwnerGeneration, session.cacheScope]);
  // A cached chat (a computer's store or the phone's own) stays read-only until the live owner matches.
  const awaitingOwner =
    cloudConversationCacheClient.available() &&
    shouldConfirmIdentity &&
    !identityConfirmed &&
    !cachedOwnerRejected;
  const pausedOwnerGeneration =
    (authBootstrap.status === "reauth_required" || awaitingOwner) &&
    session.hasConnectedAccount &&
    Boolean(expectedSubject) &&
    isAccountScope(session.cacheScope)
      ? readOwnerGeneration(session.cacheScope)
      : null;
  const mode = resolveCloudConversationSession({
    ...sessionGate,
    identityConfirmed,
    identityIsLoading: shouldConfirmIdentity && identity === undefined,
  });
  useEffect(() => {
    if (authBootstrap.status === "ready") {
      reportCloudReadiness("cloud.auth-bootstrap-ready", {
        outcome: "success",
      });
    }
    if (!session.isLoading && session.hasSession) {
      reportCloudReadiness("cloud.session-ready", { outcome: "success" });
    }
    if (!auth.isLoading && auth.isAuthenticated) {
      reportCloudReadiness("cloud.auth-ready", { outcome: "success" });
    }
    if (identityConfirmed) {
      reportCloudReadiness("cloud.identity-confirmed", { outcome: "success" });
    }
    if (mode.isCloudConversationReady) {
      reportCloudReadiness("cloud.conversation-ready", { outcome: "success" });
    }
  }, [
    authBootstrap.status,
    auth.isAuthenticated,
    auth.isLoading,
    identityConfirmed,
    mode.isCloudConversationReady,
    session.hasSession,
    session.isLoading,
  ]);
  return {
    ...mode,
    sessionGate,
    accountScope: session.cacheScope,
    expectedSubject,
    ownerSubject,
    ownerGeneration: confirmedOwnerGeneration,
    isCloudConversationPaused: pausedOwnerGeneration !== null,
    pausedOwnerGeneration,
    accountUser: session.user,
    mainConversationId: identityConfirmed ? (identity?.conversationId ?? null) : null,
    refreshMainConversation,
    identityRevision: session.identityRevision,
    error: authBootstrap.error,
    authBootstrapStatus: authBootstrap.status,
    retryAuthBootstrap: authBootstrap.retryAuthBootstrap,
  };
}
