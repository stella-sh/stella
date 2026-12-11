import { useCallback, useEffect, useRef, useState } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { translateNow } from "@/shared/i18n";
import { chatGptCodeRefused, chatGptRetryForCallback, type ChatGptRetry } from "./chatgpt-connect-retry";

export type EngineConnectFlow =
  | { kind: "browser"; provider: "chatgpt" }
  | {
      kind: "paste";
      provider: "chatgpt";
      connectId: string;
      authorizeUrl: string;
    };

export type EngineConnectOptions = {
  accountId?: string;
  clientId?: string;
  enablePlanUsage?: boolean;
};

const messageOf = (error: unknown): string | null =>
  error instanceof Error && error.message ? error.message : null;

export function useEngineConnect() {
  const [flow, setFlow] = useState<EngineConnectFlow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settleRef = useRef<((outcome: boolean | Error) => void) | null>(null);
  const flowRef = useRef<EngineConnectFlow | null>(null);
  // After ChatGPT refused a pasted sign-in's code: the registration it issued (or the account it was
  // saved as), which "Open ChatGPT again" signs in to (the refused attempt is spent).
  const registeredRef = useRef<ChatGptRetry | null>(null);
  flowRef.current = flow;

  const settle = useCallback((outcome: boolean | Error) => {
    flowRef.current = null;
    setFlow(null);
    setBusy(false);
    const done = settleRef.current;
    settleRef.current = null;
    done?.(outcome);
  }, []);

  const cancel = useCallback(() => {
    const current = flowRef.current;
    if (current?.kind === "paste") {
      void backendClient
        .call("engines.cancelConnect", { connectId: current.connectId })
        .catch(() => undefined);
    } else if (current) {
      void window.desktop?.system?.cancelChatGptCloudConnect?.().catch(() => undefined);
    }
    setError(null);
    settle(false);
  }, [settle]);

  const runInMain = useCallback(
    (run: () => Promise<unknown>): Promise<boolean> => {
      const next: EngineConnectFlow = { kind: "browser", provider: "chatgpt" };
      flowRef.current = next;
      setFlow(next);
      return new Promise<boolean>((resolve, reject) => {
        settleRef.current = (outcome) =>
          outcome instanceof Error ? reject(outcome) : resolve(outcome);
        run().then(
          () => {
            if (flowRef.current === next) settle(true);
          },
          (caught: unknown) => {
            if (flowRef.current !== next) return;
            const message = messageOf(caught);
            if (message && /cancel/iu.test(message)) {
              settle(false);
              return;
            }
            settle(new Error(message ?? translateNow("cloudPlacement.errors.connectFailed")));
          },
        );
      });
    },
    [settle],
  );

  const start = useCallback(
    async (options: EngineConnectOptions = {}): Promise<boolean> => {
      if (flowRef.current) cancel();
      registeredRef.current = null;
      setError(null);
      const connectInMain = window.desktop?.system?.connectChatGptCloud;
      if (connectInMain) {
        return await runInMain(() => connectInMain(options));
      }
      setBusy(true);
      let next: EngineConnectFlow;
      try {
        const started = await backendClient.call("engines.startConnect", {
          provider: "chatgpt",
          ...(options.accountId ? { accountId: options.accountId } : {}),
          ...(options.clientId ? { clientId: options.clientId } : {}),
          ...(options.enablePlanUsage ? { enablePlanUsage: true } : {}),
        });
        next = {
          kind: "paste",
          provider: "chatgpt",
          connectId: started.connectId,
          authorizeUrl: started.authorizeUrl,
        };
      } finally {
        setBusy(false);
      }
      openExternalUrl(next.authorizeUrl);
      return await new Promise<boolean>((resolve, reject) => {
        settleRef.current = (outcome) =>
          outcome instanceof Error ? reject(outcome) : resolve(outcome);
        flowRef.current = next;
        setFlow(next);
      });
    },
    [cancel, runInMain],
  );

  const openAuthorizePage = useCallback(() => {
    const current = flowRef.current;
    if (current?.kind !== "paste") return;
    const registered = registeredRef.current;
    if (!registered) {
      openExternalUrl(current.authorizeUrl);
      return;
    }
    // Hand the waiting caller over to the new attempt on the registration ChatGPT issued.
    const settleCaller = settleRef.current;
    settleRef.current = null;
    registeredRef.current = null;
    flowRef.current = null;
    const failed = (caught: unknown) => {
      flowRef.current = null;
      setFlow(null);
      settleCaller?.(caught instanceof Error ? caught : new Error(String(caught)));
    };
    void start(registered).then(
      (outcome) => settleCaller?.(outcome),
      // A server that doesn't know the registration (one before e7bfc1001e whose "Sign in again"
      // account is gone) refuses it: start a new one instead.
      (caught: unknown) =>
        "clientId" in registered ? start().then((outcome) => settleCaller?.(outcome), failed) : failed(caught),
    );
  }, [start]);

  const finish = useCallback(
    async (pasted: string) => {
      const current = flowRef.current;
      if (current?.kind !== "paste" || !pasted.trim()) return;
      setBusy(true);
      setError(null);
      try {
        await backendClient.call("engines.finishConnect", {
          connectId: current.connectId,
          pastedInput: pasted.trim(),
        });
        if (flowRef.current === current) settle(true);
      } catch (caught) {
        const message = messageOf(caught);
        if (chatGptCodeRefused(message, caught)) {
          registeredRef.current = await chatGptRetryForCallback(pasted, caught);
          setBusy(false);
          setError(translateNow("mobile.engineAccounts.chatgptNotAccepted"));
          return;
        }
        setBusy(false);
        setError(message ?? translateNow("cloudPlacement.errors.connectFailed"));
      }
    },
    [settle],
  );

  useEffect(
    () => () => {
      const current = flowRef.current;
      if (current?.kind === "browser") {
        void window.desktop?.system?.cancelChatGptCloudConnect?.().catch(() => undefined);
      }
      settleRef.current?.(false);
    },
    [],
  );

  return { flow, busy, error, start, cancel, finish, openAuthorizePage };
}

export type EngineConnect = ReturnType<typeof useEngineConnect>;
