import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle, Button, showToast } from "@/kit";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useClaudeInstallThenSignIn } from "@/features/claude/use-claude-cli-install";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useClaudeLogin, type ClaudeLoginTarget } from "@/features/claude/use-claude-login";
import { useEngineConnect } from "@/features/cloud/use-engine-connect";
import { useModelDestination } from "@/features/execution-placement/use-model-destination";
import { usePaidPlan } from "@/global/billing/use-paid-plan";
import { useT } from "@/shared/i18n";
import { accountMenu } from "@/shell/account-menu/account-menu-store";
import { AntigravitySignInPrompt } from "../antigravity/AntigravitySignInPrompt";
import { announceChatGptPlanUse, announceChatGptPlanUseOff } from "../chatgpt/ChatGptBrand";
import { ClaudeCliInstallStatus } from "../claude/ClaudeCliInstallStatus";
import { ClaudeLoginPrompt } from "../claude/ClaudeLoginPrompt";
import { ClaudeSyncNoticeDialog, useClaudeSyncNotice } from "../claude/ClaudeSyncNotice";
import { EngineConnectPrompt } from "../cloud/EngineConnectPrompt";
import { aiSignIn, useAiSignInRequest, type AiSignInRequest } from "./ai-sign-in-store";
import { PLAN_NAME_KEYS, sameEmail, useAiAccounts } from "./use-ai-accounts";

const K = "settings.engineAccounts";
const LISTED_WAIT_MS = 20_000;

type Ends = { onDone: (email: string | undefined) => void; onCancel: () => void };
type Flow = Ends & { request: AiSignInRequest };

function SignInDialog({ request, onClose, children }: { request: AiSignInRequest; onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  return (
    <Dialog id="ai-sign-in-dialog" open onOpenChange={(open) => !open && onClose()} size="sm" fit closeOnBackdrop={false} label={t(PLAN_NAME_KEYS[request.plan])}>
      <DialogHeader>
        <DialogTitle>{t(PLAN_NAME_KEYS[request.plan])}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <DialogBody>
        <col w="full" px={24} pb={20}>{children}</col>
      </DialogBody>
    </Dialog>
  );
}

function ClaudeSignIn({ request, onDone, onCancel }: Flow) {
  const t = useT();
  const { destination } = useModelDestination();
  const local = useClaudeLocalAccounts();
  const login = useClaudeLogin({
    onSignedIn: ({ email }, target) => {
      if (target.place === "local") void local.reload();
      onDone(email ?? request.email);
    },
  });
  const target = (): ClaudeLoginTarget => {
    const email = request.email ? { email: request.email } : {};
    if (destination.kind === "cloud" || !local.available) return { place: "cloud", ...email };
    if (destination.kind === "device" && destination.deviceId) return { place: "device", deviceId: destination.deviceId, deviceName: destination.place, ...email };
    const configId = request.claudeConfigId ?? (!request.email && local.defaultSignedOut ? "default" : undefined);
    return { place: "local", ...(configId ? { configId } : {}), ...email };
  };
  const signIn = () => void login.start(target());
  const install = useClaudeInstallThenSignIn({ reload: local.reload, signIn });
  const ready = !local.available || local.loaded;
  const missing = local.available && local.loaded && !local.cliInstalled && target().place === "local";
  const started = useRef(false);
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    if (!missing) signIn();
    else if (install.available) void install.run();
  });
  const cancel = () => {
    login.cancel();
    onCancel();
  };
  const installing = install.state.status === "installing" || install.state.status === "error";
  return (
    <SignInDialog request={request} onClose={cancel}>
      {installing ? (
        <ClaudeCliInstallStatus state={install.state} onRetry={() => void install.run()} />
      ) : missing && !install.available ? (
        <text w="full">{t("chat.connectPlan.claudeCliMissing")}</text>
      ) : (
        <ClaudeLoginPrompt login={{ ...login, cancel }} />
      )}
    </SignInDialog>
  );
}

function ChatGptSignIn({ request, onDone, onCancel }: Flow) {
  const t = useT();
  const { destination } = useModelDestination();
  const chatgpt = useChatGptProfiles();
  const connect = useEngineConnect();
  const here = chatgpt.available && destination.kind !== "cloud";
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const run = async () => {
      if (here) {
        const profile = await chatgpt.signIn(request.chatGpt);
        if (!profile) return onCancel();
        if (!profile.planUsage) {
          announceChatGptPlanUseOff();
          return onCancel();
        }
        announceChatGptPlanUse();
        return onDone(profile.email ?? request.email);
      }
      if (!(await connect.start(request.chatGpt))) return onCancel();
      announceChatGptPlanUse();
      onDone(request.email);
    };
    run().catch((error: unknown) => {
      showToast({ title: error instanceof Error && error.message ? error.message : t(`${K}.errorGeneric`), variant: "error" });
      onCancel();
    });
  });
  const cancel = here ? chatgpt.cancelSignIn : connect.cancel;
  return (
    <SignInDialog request={request} onClose={() => { cancel(); onCancel(); }}>
      {here ? (
        <row w="full" align="center" justify="between" gap={12}>
          <text grow={1} minW={0} shrink>{t(`${K}.chatgptBrowserWaiting`)}</text>
          <Button variant="ghost" size="sm" onPress={cancel}>{t("common.cancel")}</Button>
        </row>
      ) : (
        <EngineConnectPrompt connect={connect} />
      )}
    </SignInDialog>
  );
}

function GeminiSignIn({ request, onDone, onCancel }: Flow) {
  const antigravity = useAntigravity();
  const started = useRef(false);
  const start = () => void antigravity.start().then((status) => status && onDone(undefined));
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start();
  });
  const cancel = () => {
    antigravity.cancel();
    onCancel();
  };
  return (
    <SignInDialog request={request} onClose={cancel}>
      <AntigravitySignInPrompt antigravity={{ ...antigravity, cancel }} onStart={start} />
    </SignInDialog>
  );
}

const FLOWS = { claude: ClaudeSignIn, chatgpt: ChatGptSignIn, gemini: GeminiSignIn };

/** Once the new account is in the list: use it when that is why it was added, and show it in the menu. */
function AfterSignIn({ request, email, onEnd }: { request: AiSignInRequest; email: string | undefined; onEnd: () => void }) {
  const { accounts, stella } = useAiAccounts();
  const paid = usePaidPlan();
  const use = useRef(request.thenUse || (stella.inUse && paid === false));
  const finished = useRef(false);
  const account = accounts.find((entry) => entry.plan === request.plan && !entry.checking && !entry.signIn && (!email || sameEmail(entry.email, email)));
  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    accountMenu.open();
    onEnd();
  }, [onEnd]);
  useEffect(() => {
    if (!account || finished.current) return;
    if (!use.current || account.inUse) return finish();
    use.current = false;
    void account.use().then(finish);
  }, [account, finish]);
  useEffect(() => {
    const timer = setTimeout(finish, LISTED_WAIT_MS);
    return () => clearTimeout(timer);
  }, [finish]);
  return null;
}

export const AiSignInHost = memo(function AiSignInHost() {
  const request = useAiSignInRequest();
  const notice = useClaudeSyncNotice();
  const [signedIn, setSignedIn] = useState<{ id: number; email: string | undefined } | null>(null);
  const end = useCallback(() => request && aiSignIn.end(request.id), [request]);
  const Flow = request ? FLOWS[request.plan] : null;
  return (
    <>
      {request && Flow ? (
        signedIn?.id === request.id ? (
          <AfterSignIn key={request.id} request={request} email={signedIn.email} onEnd={end} />
        ) : (
          <Flow
            key={request.id}
            request={request}
            onCancel={end}
            onDone={(email) => {
              if (request.plan === "claude") notice.announce();
              setSignedIn({ id: request.id, email });
            }}
          />
        )
      ) : null}
      <ClaudeSyncNoticeDialog open={notice.open} onDismiss={notice.dismiss} />
    </>
  );
});