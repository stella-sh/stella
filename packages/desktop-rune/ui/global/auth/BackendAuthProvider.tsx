import { showToast } from "../../kit";
import {
  enterSignedOutLocalMode,
  useChatStorageMode,
  useMemorySyncHeld,
} from "@/features/chat/services/chat-storage-preference";
import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { MagicLinkAuthProvider } from "@/global/auth/useMagicLinkAuth";
import { clearCachedToken } from "@/global/auth/services/auth-token";
import {
  getAuthSessionSnapshot,
  refreshAuthSession,
  useDesktopAuthSession,
  waitForBrowserAuthHandoff,
} from "@/global/auth/services/auth-session";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { translateNow } from "@/shared/i18n";

export type AuthBootstrapStatus =
  | "loading_session"
  | "ready"
  | "signed_out"
  | "reauth_required"
  | "needs_pairing"
  | "failed";

type AuthBootstrapState = {
  status: AuthBootstrapStatus;
  error: string | null;
};

type AuthBootstrapContextValue = AuthBootstrapState & {
  runtimeAuthReady: boolean;
  retryAuthBootstrap: () => void;
};

const AuthBootstrapContext = createContext<AuthBootstrapContextValue>({
  status: "loading_session",
  error: null,
  runtimeAuthReady: false,
  retryAuthBootstrap: () => {},
});

export function useAuthBootstrapState() {
  return useContext(AuthBootstrapContext);
}

export function useAuthState() {
  const session = useDesktopAuthSession();
  const sessionUserId =
    (session.data as { user?: { id?: string } } | null | undefined)?.user?.id ??
    null;
  const isAuthenticated = Boolean(session.data && sessionUserId?.trim());
  const isLoading = Boolean(session.isPending);
  return useMemo(
    () => ({ isLoading, isAuthenticated }),
    [isAuthenticated, isLoading],
  );
}

export const authBootstrapStateFor = (
  snapshot: ReturnType<typeof getAuthSessionSnapshot>,
): AuthBootstrapState => {
  if (snapshot.isPending && !snapshot.data) {
    return { status: "loading_session", error: null };
  }
  if (snapshot.status === "reauth_required") {
    return { status: "reauth_required", error: null };
  }
  if (snapshot.data) {
    const snapshotUserId = (
      snapshot.data as { user?: { id?: string | null } }
    ).user?.id?.trim();
    return snapshotUserId
      ? { status: "ready", error: null }
      : {
          status: "failed",
          error: translateNow("global.auth.identityUnverified"),
        };
  }
  if (snapshot.status !== "signed_out") {
    return { status: "loading_session", error: null };
  }
  return {
    status: isSelfHostedServer() ? "needs_pairing" : "signed_out",
    error: null,
  };
};

const initialAuthBootstrapState = (): AuthBootstrapState => {
  if (!window.desktop) return { status: "loading_session", error: null };
  const state = authBootstrapStateFor(getAuthSessionSnapshot());
  if (state.status === "signed_out") enterSignedOutLocalMode();
  return state;
};

function DesktopAuthRuntimeEffects({
  retryAttempt,
  setAuthBootstrapState,
}: {
  retryAttempt: number;
  setAuthBootstrapState: (state: AuthBootstrapState) => void;
}) {
  const session = useDesktopAuthSession();

  useEffect(() => {
    let cancelled = false;
    void waitForBrowserAuthHandoff().then((handoff) => {
      if (cancelled) return;
      if (handoff === "failed") {
        showToast({
          title: translateNow("global.auth.handoffFailedTitle"),
          description: translateNow("global.auth.handoffFailedBody"),
          variant: "error",
          action: SIGN_IN_TOAST_ACTION,
        });
      }

      const state = authBootstrapStateFor(getAuthSessionSnapshot());
      if (state.status === "signed_out") enterSignedOutLocalMode();
      setAuthBootstrapState(state);
    });

    return () => {
      cancelled = true;
    };
  }, [
    retryAttempt,
    session.data,
    session.isPending,
    session.status,
    setAuthBootstrapState,
  ]);

  const chatStorageMode = useChatStorageMode();
  useEffect(() => {
    const systemApi = window.desktop?.system;
    if (!systemApi?.setCloudSyncEnabled) {
      return;
    }

    void systemApi.setCloudSyncEnabled({ enabled: chatStorageMode === "cloud" });
  }, [chatStorageMode]);

  const memorySyncHeld = useMemorySyncHeld();
  useEffect(() => {
    void window.desktop?.memorySync
      ?.setHeld({ held: memorySyncHeld })
      .catch(() => undefined);
  }, [memorySyncHeld]);

  useEffect(() => {
    const systemApi = window.desktop?.system;
    if (!systemApi?.onAuthSessionInvalidated) {
      return;
    }

    return systemApi.onAuthSessionInvalidated(() => {
      clearCachedToken();
      void refreshAuthSession({ silent: true });
    });
  }, []);

  useEffect(
    () =>
      window.desktop?.system.onBrowserSignInResult?.((result) => {
        if (!result.ok) return;
        clearCachedToken();
        void refreshAuthSession();
      }),
    [],
  );

  return null;
}

export function BackendAuthProvider({
  children,
  enableRuntimeEffects = true,
}: {
  children: ReactNode;
  enableRuntimeEffects?: boolean;
}) {
  const [authBootstrapState, setAuthBootstrapStateRaw] =
    useState<AuthBootstrapState>(() =>
      enableRuntimeEffects
        ? initialAuthBootstrapState()
        : {
            status: "ready",
            error: null,
          },
    );
  const setAuthBootstrapState = useCallback(
    (next: AuthBootstrapState) =>
      setAuthBootstrapStateRaw((previous) =>
        previous.status === next.status && previous.error === next.error
          ? previous
          : next,
      ),
    [],
  );
  const [retryAttempt, setRetryAttempt] = useState(0);
  const retryAuthBootstrap = useCallback(() => {
    clearCachedToken();
    setAuthBootstrapState({ status: "loading_session", error: null });
    setRetryAttempt((attempt) => attempt + 1);
  }, []);
  const authBootstrapValue = useMemo(
    () => ({
      ...authBootstrapState,
      runtimeAuthReady: authBootstrapState.status === "ready",
      retryAuthBootstrap,
    }),
    [authBootstrapState, retryAuthBootstrap],
  );

  return (
    <AuthBootstrapContext.Provider value={authBootstrapValue}>
      <MagicLinkAuthProvider>
        {enableRuntimeEffects ? (
          <DesktopAuthRuntimeEffects
            retryAttempt={retryAttempt}
            setAuthBootstrapState={setAuthBootstrapState}
          />
        ) : null}
        {children}
      </MagicLinkAuthProvider>
    </AuthBootstrapContext.Provider>
  );
}
