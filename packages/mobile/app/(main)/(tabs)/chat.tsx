import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { Text } from "../../../src/components/Text";
import { useIsFocused, useRouter } from "expo-router";
import { authClient } from "../../../src/lib/auth-client";
import {
  followDesktopDeviceIdSuccession,
  getPreferredPhoneAccess,
  listStoredPairedPhoneAccess,
  setPreferredDesktopDeviceId,
  type StoredPhoneAccess,
} from "../../../src/lib/phone-access";
import {
  CLOUD_EXECUTION_TARGET,
  getMobileExecutionTarget,
  getMobileExecutionTargetSetAt,
  setMobileExecutionTarget,
} from "../../../src/lib/execution-target";
import {
  listExecutionDevices,
  type AutomaticExecutionTarget,
} from "../../../src/lib/execution-placement";
import { updateStellaWidget } from "../../../src/lib/home-widget";
import { notifySuccess } from "../../../src/lib/haptics";
import {
  consumePendingShare,
  subscribePendingShare,
} from "../../../src/lib/pending-share";
import { subscribeNextStep } from "../../../src/lib/next-step";
import {
  clearPendingComposerDraft,
  peekPendingComposerDraft,
} from "../../../src/lib/onboarding-handoff";
import { hasAiConsent } from "../../../src/lib/ai-consent";
import { type ChatThread } from "../../../src/lib/use-chat-thread";
import {
  useCloudCanonicalChatThread,
  useCloudConversationAuthority,
} from "../../../src/lib/use-cloud-canonical-chat-thread";
import { useCloudModelSettings } from "../../../src/lib/use-cloud-model-settings";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { usesCloudModelSettings } from "../../../src/lib/cloud-model-selection";
import { resolveRealtimeVoiceRoute } from "../../../src/lib/realtime-voice-routing";
import { useIsOffline } from "../../../src/lib/use-network-status";
import {
  publishActivityHub,
  publishComputerControl,
} from "../../../src/lib/main-shell-store";
import { useColors } from "../../../src/theme/theme-context";
import { fonts } from "../../../src/theme/fonts";
import { ChatPane } from "../../../src/components/ChatPane";
import {
  mainContentStyles,
  useShellTopInset,
} from "../../../src/components/MainScreenSurface";
import { ArtifactViewer } from "../../../src/components/ArtifactViewer";
import { ViewFullScreenHost } from "../../../src/views/ViewSurface";
import { useChatSendQueue } from "../../../src/lib/chat-send-queue";
import { CloudBrowserInterventionCard } from "../../../src/components/CloudBrowserInterventionCard";
import { CloudConnectorConnectCard } from "../../../src/components/CloudConnectorConnectCard";
import { SavedLoginsChatCards } from "../../../src/components/SavedLoginsCards";
import { UserAskCard } from "../../../src/components/UserAskCard";
import { ChatIssueNotice } from "../../../src/components/ChatIssueNotice";
import { ComposerNotice } from "../../../src/components/ComposerNotice";
import { dismissComposerNotice, showComposerNotice } from "../../../src/lib/composer-notice";
import { CloudBoundary } from "../../../src/components/CloudBoundary";
import type { ChatArtifact } from "../../../src/types";
import { useT } from "../../../src/i18n";
import { useConnectPlanResend } from "../../../src/lib/connect-plan";

// The model pill here could only be shown by a switch that's gone, so a saved choice left some
// people with a pill they couldn't hide. The pill is gone from this chat; drop that choice.
void AsyncStorage.removeItem("stella-mobile.composer-model-picker-pinned").catch(() => undefined);

const STATUS_POLL_MS = 20_000;
const HANDOFF_SEND_RETRY_MS = 400;
const HANDOFF_SEND_MAX_ATTEMPTS = 150;

type DeviceStatus = {
  checking: boolean;
  available: boolean | null;
  platform: string | null;
};

export default function ChatScreen() {
  return <SignedInChatScreen />;
}

function SignedInChatScreen() {
  const authority = useCloudConversationAuthority();
  // The chat needs an account. Signed out (a new install after onboarding, or after signing out),
  // sign-in comes first instead of a chat that waits forever; a prompt typed during onboarding
  // stays held and is sent once signed in.
  const session = authClient.useSession();
  const signedOut = !session.isPending && !session.data?.user;
  const router = useRouter();
  const focused = useIsFocused();
  useEffect(() => {
    if (signedOut && focused) router.replace("/login");
  }, [signedOut, focused, router]);
  return (
    <View style={[mainContentStyles.content, chatContentStyle]}>
      {authority.status !== "ready" ? (
        <CloudAuthorityGate
          loading={authority.status === "loading"}
          issue={authority.issue?.message ?? null}
          retry={
            authority.status === "failed" && authority.issue.retryable
              ? authority.retry
              : null
          }
        />
      ) : (
        <SignedInCanonicalChat
          key={`${authority.authority.accountScope}:${authority.authority.ownerGeneration}:${authority.authority.conversationId}`}
          authority={authority.authority}
          reloadAuthority={authority.retry}
        />
      )}
    </View>
  );
}

function SignedInCanonicalChat(props: {
  authority: NonNullable<
    ReturnType<typeof useCloudConversationAuthority>["authority"]
  >;
  reloadAuthority: () => void;
}) {
  const [access, setAccess] = useState<StoredPhoneAccess | null>(null);
  const [pairedDesktops, setPairedDesktops] = useState<StoredPhoneAccess[]>([]);
  const [executionTarget, setExecutionTarget] =
    useState<AutomaticExecutionTarget>(CLOUD_EXECUTION_TARGET);
  const [pairingResolved, setPairingResolved] = useState(false);
  useEffect(() => {
    void Promise.all([
      getPreferredPhoneAccess(),
      listStoredPairedPhoneAccess(),
      getMobileExecutionTarget(),
    ]).then(([stored, paired, target]) => {
      setAccess(stored);
      setPairedDesktops(paired);
      const targetStillPaired =
        target.mode !== "device" ||
        paired.some((entry) => entry.desktopDeviceId === target.deviceId);
      setExecutionTarget(targetStillPaired ? target : CLOUD_EXECUTION_TARGET);
      if (!targetStillPaired) {
        void setMobileExecutionTarget(CLOUD_EXECUTION_TARGET);
      }
      setPairingResolved(true);
      if (!stored) updateStellaWidget({ paired: false, online: false });
    });
  }, []);

  const cloudModelsActive = usesCloudModelSettings(
    executionTarget,
    Boolean(access),
  );
  const cloudModelSettings = useCloudModelSettings(true);
  const thread = useCloudCanonicalChatThread(props.authority, {
    reloadAuthority: props.reloadAuthority,
    access,
    executionTarget,
    ...(cloudModelsActive && cloudModelSettings.execution
      ? { execution: cloudModelSettings.execution }
      : {}),
  });

  const updateAccess = useCallback((next: StoredPhoneAccess) => {
    setAccess(next);
    setPairedDesktops((current) => [
      next,
      ...current.filter(
        (entry) => entry.desktopDeviceId !== next.desktopDeviceId,
      ),
    ]);
  }, []);

  const updateExecutionTarget = useCallback(
    (next: AutomaticExecutionTarget, setAt?: number) => {
      setExecutionTarget(next);
      void setMobileExecutionTarget(next, setAt);
      if (next.mode === "device") {
        const selected = pairedDesktops.find(
          (entry) => entry.desktopDeviceId === next.deviceId,
        );
        if (selected) {
          setAccess(selected);
          void setPreferredDesktopDeviceId(selected.desktopDeviceId);
        }
      }
    },
    [pairedDesktops],
  );

  const destinationSwitch = thread.destinationSwitch;
  useEffect(() => {
    if (!pairingResolved || !destinationSwitch) return;
    let active = true;
    void getMobileExecutionTargetSetAt().then((setAt) => {
      if (!active || destinationSwitch.at <= setAt) return;
      const destination = destinationSwitch.destination;
      if (destination.toLowerCase() === "cloud") {
        updateExecutionTarget(CLOUD_EXECUTION_TARGET, destinationSwitch.at);
      } else if (
        pairedDesktops.some((entry) => entry.desktopDeviceId === destination)
      ) {
        updateExecutionTarget(
          { mode: "device", deviceId: destination },
          destinationSwitch.at,
        );
      }
    });
    return () => {
      active = false;
    };
  }, [
    destinationSwitch,
    pairedDesktops,
    pairingResolved,
    updateExecutionTarget,
  ]);

  return (
    <ChatSurface
      thread={thread}
      cloudModelSettings={cloudModelSettings}
      access={access}
      pairedDesktops={pairedDesktops}
      executionTarget={executionTarget}
      pairingResolved={pairingResolved}
      onAccessChange={updateAccess}
      onExecutionTargetChange={updateExecutionTarget}
    />
  );
}

function CloudAuthorityGate(props: {
  loading: boolean;
  issue: string | null;
  retry: (() => void) | null;
}) {
  const colors = useColors();
  const t = useT();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const topInset = useShellTopInset();

  return (
    <View style={[styles.centerSurface, { paddingTop: topInset }]}>
      {props.loading ? (
        <ActivityIndicator color={colors.textMuted} />
      ) : (
        <>
          <Text style={styles.gateMessage}>{props.issue}</Text>
          {props.retry ? (
            <Pressable
              accessibilityRole="button"
              onPress={props.retry}
              style={styles.retry}
            >
              <Text style={styles.retryText}>
                {t("mobile.common.tryAgain")}
              </Text>
            </Pressable>
          ) : null}
        </>
      )}
    </View>
  );
}

function ChatSurface(props: {
  thread: ChatThread;
  cloudModelSettings: ReturnType<typeof useCloudModelSettings>;
  access: StoredPhoneAccess | null;
  pairedDesktops: StoredPhoneAccess[];
  executionTarget: AutomaticExecutionTarget;
  pairingResolved: boolean;
  onAccessChange: (access: StoredPhoneAccess) => void;
  onExecutionTargetChange: (target: AutomaticExecutionTarget) => void;
}) {
  const {
    thread,
    cloudModelSettings,
    access,
    pairedDesktops,
    executionTarget,
    pairingResolved,
    onAccessChange,
    onExecutionTargetChange,
  } = props;
  const colors = useColors();
  const t = useT();
  const session = authClient.useSession();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const offline = useIsOffline();
  const isFocused = useIsFocused();
  const [composerReserve, setComposerReserve] = useState(0);
  const [selectedArtifact, setSelectedArtifact] = useState<ChatArtifact | null>(
    null,
  );
  const [selectedGallery, setSelectedGallery] = useState<
    readonly ChatArtifact[] | null
  >(null);
  const openArtifact = useCallback(
    (artifact: ChatArtifact, gallery?: readonly ChatArtifact[]) => {
      setSelectedGallery(gallery ?? null);
      setSelectedArtifact(artifact);
    },
    [],
  );
  const [appActive, setAppActive] = useState(
    () =>
      AppState.currentState !== "background" &&
      AppState.currentState !== "inactive",
  );
  const [status, setStatus] = useState<DeviceStatus>({
    checking: true,
    available: null,
    platform: null,
  });
  const { setDraft, addAttachments } = thread;
  useConnectPlanResend({
    conversationId: thread.conversationId ?? null,
    messages: thread.messages,
    setDraft,
    settings: cloudModelSettings,
  });

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active" || next === "unknown");
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    const applyShare = () => {
      const share = consumePendingShare();
      if (!share) return;
      if (share.text) {
        setDraft((previous: string) =>
          previous.trim()
            ? `${previous.trimEnd()} ${share.text}`
            : (share.text ?? ""),
        );
      }
      if (share.attachments?.length) addAttachments(share.attachments);
    };
    applyShare();
    return subscribePendingShare(applyShare);
  }, [addAttachments, setDraft]);

  // A reply's next step (its ```next block's button) is sent as the person's own message.
  const sendNextStepPrompt = thread.sendPrompt;
  useEffect(() => subscribeNextStep((text) => void sendNextStepPrompt?.(text)), [sendNextStepPrompt]);

  const [handoffDraft] = useState(peekPendingComposerDraft);
  const sendRef = useRef(thread.send);
  sendRef.current = thread.send;
  const draftStore = thread.draftStore;
  useEffect(() => {
    if (!handoffDraft) return;
    clearPendingComposerDraft();
    setDraft(handoffDraft.text);
  }, [handoffDraft, setDraft]);

  const checkStatus = useCallback(
    async (desktopDeviceId: string) => {
      try {
        const devices = await listExecutionDevices();
        const device = devices.find(
          (entry) => entry.deviceId === desktopDeviceId,
        );
        if (!device) {
          const moved = await followDesktopDeviceIdSuccession(
            desktopDeviceId,
          ).catch(() => null);
          if (moved) {
            onAccessChange(moved);
            return false;
          }
        }
        const available = device?.online === true;
        const label = device?.label?.trim() || null;
        setStatus({ checking: false, available, platform: label });
        updateStellaWidget({
          paired: true,
          online: available,
          ...(label ? { platform: label } : {}),
        });
        return available;
      } catch {
        setStatus((prev) => ({ ...prev, checking: false, available: false }));
        return false;
      }
    },
    [onAccessChange],
  );

  useEffect(() => {
    if (!access) {
      setStatus({ checking: false, available: null, platform: null });
      return;
    }
    if (!isFocused || !appActive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      await checkStatus(access.desktopDeviceId);
      if (cancelled) return;
      timer = setTimeout(() => void tick(), STATUS_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [access, appActive, checkStatus, isFocused]);

  const previousAvailableRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (previousAvailableRef.current === false && status.available === true) {
      notifySuccess();
    }
    previousAvailableRef.current = status.available;
  }, [status.available]);

  const { conversationTasks, conversationArtifacts } = thread;
  const hubConversationId = thread.conversationId ?? null;
  const lastMessage = thread.messages.at(-1);
  const hubRevision = lastMessage
    ? `${thread.messages.length}:${lastMessage.id}:${lastMessage.text.length}`
    : null;
  useEffect(() => {
    publishActivityHub({
      tasks: conversationTasks,
      artifacts: conversationArtifacts,
      access,
      conversationId: hubConversationId,
      revision: hubRevision,
    });
  }, [conversationTasks, conversationArtifacts, access, hubConversationId, hubRevision]);
  useEffect(
    () => () => {
      publishActivityHub(null);
      publishComputerControl(null);
    },
    [],
  );

  const platformLabel =
    status.platform?.trim() || t("mobile.computer.defaultDeviceLabel");
  const statusLabel = status.checking
    ? t("mobile.computer.statusChecking")
    : status.available
      ? t("mobile.computer.statusConnected")
      : t("mobile.computer.statusAsleep");

  const connecting = status.checking;
  const computerModel = useMemo(
    () => ({ label: cloudModelSettings.label, settings: cloudModelSettings }),
    [cloudModelSettings],
  );
  useEffect(() => {
    if (!pairingResolved) return;
    publishComputerControl({
      access,
      pairedDesktops,
      platformLabel,
      statusLabel,
      statusAvailable: status.available,
      connecting,
      onRepaired: onAccessChange,
      executionTarget,
      onExecutionTargetChange,
      model: computerModel,
    });
  }, [
    pairingResolved,
    access,
    pairedDesktops,
    platformLabel,
    statusLabel,
    status.available,
    connecting,
    onAccessChange,
    executionTarget,
    onExecutionTargetChange,
    computerModel,
  ]);

  const signedOutTrial = !session.isPending && !session.data?.user;
  const heldSignedOutSendRef = useRef(false);
  const submitSignedOutTrial = useCallback(() => {
    const draft = thread.draftStore.get().trim();
    if (!draft) return null;
    heldSignedOutSendRef.current = true;
    showComposerNotice({
      id: "held-send",
      conversationId: null,
      kind: "sign-in",
      title: t("chat.heldSend.title"),
      description: t("chat.heldSend.description"),
    });
    return null;
  }, [t, thread.draftStore]);
  const sendReady = signedOutTrial || thread.composerGate.kind === "ready";
  useEffect(() => {
    if (signedOutTrial || !heldSignedOutSendRef.current || thread.composerGate.kind !== "ready") return;
    heldSignedOutSendRef.current = false;
    dismissComposerNotice("held-send");
    if (thread.draftStore.get().trim()) sendRef.current();
  }, [signedOutTrial, thread.composerGate.kind, thread.draftStore]);
  useChatSendQueue(thread.sendPrompt, thread.composerGate.kind === "ready");
  const handoffSentRef = useRef(false);
  useEffect(() => {
    if (!handoffDraft?.send || handoffSentRef.current || !sendReady) return;
    let attempts = 0;
    let timer: ReturnType<typeof setInterval> | null = null;
    const attempt = () => {
      attempts += 1;
      const settled =
        draftStore.get().trim() !== handoffDraft.text ||
        attempts > HANDOFF_SEND_MAX_ATTEMPTS ||
        (hasAiConsent() && sendRef.current() !== null);
      if (!settled) return;
      handoffSentRef.current = true;
      if (timer) clearInterval(timer);
    };
    attempt();
    if (handoffSentRef.current) return;
    timer = setInterval(attempt, HANDOFF_SEND_RETRY_MS);
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [draftStore, handoffDraft, sendReady]);
  const sendRealtimePrompt = thread.sendPrompt;
  const performRealtimeVoiceAction = useCallback(
    async (request: string) => sendRealtimePrompt?.(request) ?? null,
    [sendRealtimePrompt],
  );
  const realtimeVoiceRoute = useMemo(
    () =>
      resolveRealtimeVoiceRoute({
        executionTarget,
        preferredAccess: access,
        pairedDesktops,
      }),
    [access, executionTarget, pairedDesktops],
  );

  const issue = thread.authorityIssue ?? null;
  const chatIssue = useMemo(
    () =>
      issue
        ? {
            message: issue.message,
            retryable: issue.retryable,
            blocksSending: issue.blocksSending,
            retry: issue.retry,
          }
        : null,
    [issue?.message, issue?.retryable, issue?.blocksSending, issue?.retry],
  );
  const composerIntervention = useMemo(
    () => (
      <>
        <CloudBoundary resetKey={thread.conversationId}>
          <SavedLoginsChatCards conversationId={thread.conversationId} />
          <UserAskCard conversationId={thread.conversationId} />
          <CloudConnectorConnectCard conversationId={thread.conversationId} />
          <CloudBrowserInterventionCard
            conversationId={thread.conversationId}
          />
        </CloudBoundary>
        <ChatIssueNotice issue={chatIssue} />
        <ComposerNotice conversationId={thread.conversationId} />
      </>
    ),
    [chatIssue, thread.conversationId],
  );

  return (
    <View style={styles.screen}>
      <ChatPane
        messages={thread.messages}
        streaming={thread.sending}
        workingIndicator={thread.workingIndicator}
        emptyContent={
          <Text style={styles.emptyText}>{t("mobile.chat.emptyPrompt")}</Text>
        }
        history={{
          loading: !thread.storageLoaded,
          hasOlder: thread.hasOlderMessages,
          hasNewer: thread.hasNewerMessages,
          pageLoading: thread.historyPageLoading,
          notice: thread.historyNotice,
          onLoadOlder: thread.loadOlderMessages,
          readOlderPage: thread.readOlderPage,
          hold: thread.holdHistory,
          onLoadNewer: thread.loadNewerMessages,
        }}
        composer={{
          draftStore: thread.draftStore,
          sendReady,
          onSubmit: signedOutTrial ? submitSignedOutTrial : thread.send,
          onStop: thread.stop,
          placeholder: t("mobile.chat.composerPlaceholder"),
          intervention: composerIntervention,
        }}
        realtimeVoice={{
          conversationId: thread.conversationId,
          execution: realtimeVoiceRoute.execution,
          desktopAccess: realtimeVoiceRoute.desktopAccess,
          onAction: performRealtimeVoiceAction,
        }}
        desktopAccess={access}
        offline={offline}
        attachments={{
          items: thread.attachments,
          onAdd: thread.addAttachments,
          onRemove: thread.removeAttachment,
          onRetry: thread.retryAttachment,
          max: thread.maxAttachments,
        }}
        quotes={{
          items: thread.quotes,
          onAdd: thread.addQuote,
          onRemove: thread.removeQuote,
        }}
        pastedTexts={{
          items: thread.pastedTexts,
          onAdd: thread.addPastedText,
          onRemove: thread.removePastedText,
        }}
        onOpenArtifact={openArtifact}
        conversationId={thread.conversationId}
        activityTasks={thread.conversationTasks}
        catchingUp={thread.catchingUp}
        onFooterHeightChange={setComposerReserve}
      />
      <ViewFullScreenHost />
      <ArtifactViewer
        visible={Boolean(selectedArtifact)}
        artifact={selectedArtifact}
        access={access}
        onClose={() => {
          setSelectedArtifact(null);
          setSelectedGallery(null);
        }}
        siblings={selectedGallery ?? conversationArtifacts}
        onNavigate={setSelectedArtifact}
        bottomReserve={composerReserve}
      />
    </View>
  );
}

const chatContentStyle = { paddingTop: 0 } as const;

const makeStyles = (colors: {
  border: string;
  surface: string;
  text: string;
  textMuted: string;
}) =>
  StyleSheet.create({
    screen: { flex: 1 },
    centerSurface: {
      alignItems: "center",
      flex: 1,
      gap: 14,
      justifyContent: "center",
      paddingHorizontal: 24,
    },
    emptyText: {
      color: colors.textMuted,
      fontFamily: fonts.display.semiBold,
      fontSize: 19,
      letterSpacing: -0.5,
      opacity: 0.45,
      textAlign: "center",
    },
    gateMessage: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 14,
      lineHeight: 20,
      textAlign: "center",
    },
    retry: {
      borderColor: colors.border,
      borderRadius: 18,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: 18,
      paddingVertical: 9,
    },
    retryText: {
      color: colors.text,
      fontFamily: fonts.sans.medium,
      fontSize: 14,
    },
  } as const);
