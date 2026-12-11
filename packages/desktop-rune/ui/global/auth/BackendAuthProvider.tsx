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
          title: "Couldn’t finish sign in",
          description:
            "Your existing Stella session is still active. You can try signing in again.",
          variant: "error",
          action: SIGN_IN_TOAST_ACTION,
        });
      }

      const snapshot = getAuthSessionSnapshot();
      if (snapshot.isPending && !snapshot.data) {
        setAuthBootstrapState({ status: "loading_session", error: null });
        return;
      }
      if (snapshot.status === "reauth_required") {
        setAuthBootstrapState({ status: "reauth_required", error: null });
        return;
      }
      if (snapshot.data) {
        const snapshotUserId = (
          snapshot.data as { user?: { id?: string | null } }
        ).user?.id?.trim();
        if (!snapshotUserId) {
          setAuthBootstrapState({
            status: "failed",
            error: "Stella could not verify the signed-in identity.",
          });
          return;
        }
        setAuthBootstrapState({ status: "ready", error: null });
        return;
      }

      if (snapshot.status !== "signed_out") {
        setAuthBootstrapState({ status: "loading_session", error: null });
        return;
      }

      const selfHosted = isSelfHostedServer();
      if (!selfHosted) enterSignedOutLocalMode();
      setAuthBootstrapState({
        status: selfHosted ? "needs_pairing" : "signed_out",
        error: null,
      });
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

  // A sign-in finished in the person's browser: the desktop already holds the new session.
  // Optional call: while an update moves the checkout, the outgoing host (an older release
  // without this API) swaps in this module for a moment before it restarts.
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
  const [authBootstrapState, setAuthBootstrapState] =
    useState<AuthBootstrapState>(() =>
      enableRuntimeEffects
        ? {
            status: "loading_session",
            error: null,
          }
        : {
            status: "ready",
            error: null,
          },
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
