import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { Text } from "./Text";
import * as Clipboard from "expo-clipboard";
import * as WebBrowser from "expo-web-browser";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { authClient } from "../lib/auth-client";
import {
  isEngineConnectionUsable,
  type ChatGptSharedRegistration,
  type EngineConnection,
  type EngineProvider,
  type EngineSettings,
} from "@stella/contracts/backend/engines";
import { CHATGPT_SIWC } from "@stella/contracts/chatgpt-siwc";
import { ClaudeAccountsPanel } from "./ClaudeAccountsPanel";
import { GlassIconButton } from "./GlassIconButton";
import { Icon } from "./Icon";
import { LineField, PrimaryButton, TextAction } from "./chat-settings/kit";
import { NativeMenu } from "./NativeMenu";
import type { NativeMenuItem } from "./NativeMenu.types";
import { makeSettingsStyles } from "./settings/settings-styles";
import { getBackendClient, useBackendView } from "../lib/backend";
import { useTabBottomInset } from "../lib/bottom-bar";
import { isSelfHostedLaunch } from "../lib/server-registry";
import { tapLight } from "../lib/haptics";
import { type Colors } from "../theme/colors";
import { fonts } from "../theme/fonts";
import { fadeHex } from "../theme/oklch";
import { useColors } from "../theme/theme-context";
import { useT } from "../i18n";

type Section = {
  provider: EngineProvider;
  titleKey: string;
  connectKey: string;
};

const SECTIONS: Section[] = [
  {
    provider: "anthropic",
    titleKey: "mobile.engineAccounts.claudeSection",
    connectKey: "mobile.engineAccounts.connectClaude",
  },
  {
    provider: "chatgpt",
    titleKey: "mobile.engineAccounts.chatgptSection",
    connectKey: "mobile.engineAccounts.connectChatgpt",
  },
];

const PLAN_WELCOME_KEY = "stella-mobile.chatgpt-plan-welcome-shown";

const announceChatGptPlanUse = async (t: ReturnType<typeof useT>) => {
  try {
    if (await AsyncStorage.getItem(PLAN_WELCOME_KEY)) return;
    await AsyncStorage.setItem(PLAN_WELCOME_KEY, "1");
  } catch {}
  Alert.alert(
    t("mobile.engineAccounts.planWelcomeTitle"),
    t("mobile.engineAccounts.planWelcomeBody"),
    [
      {
        text: t("mobile.engineAccounts.manageUsage"),
        onPress: openChatGptUsage,
      },
      { text: t("mobile.common.done"), style: "cancel" },
    ],
  );
};

const CLAUDE_SYNC_NOTICE_KEY = "stella-mobile.claude-sync-notice-seen";

const announceClaudeSync = async (
  t: ReturnType<typeof useT>,
  userId: string | null,
) => {
  if (!userId) return;
  const key = `${CLAUDE_SYNC_NOTICE_KEY}:${userId}`;
  try {
    if (await AsyncStorage.getItem(key)) return;
  } catch {}
  Alert.alert(
    t("settings.engineAccounts.claudeTitle"),
    t(
      isSelfHostedLaunch
        ? "mobile.engineAccounts.claudeSyncNoteSelfHosted"
        : "mobile.engineAccounts.claudeSyncNote",
    ),
    [
      {
        text: t("common.gotIt"),
        onPress: () => {
          void AsyncStorage.setItem(key, "1").catch(() => undefined);
        },
      },
    ],
    { cancelable: false },
  );
};

export const openChatGptUsage = () => {
  void Linking.openURL(CHATGPT_SIWC.manageUsageUrl).catch(() => undefined);
};

export const accountInitials = (
  row: Pick<EngineConnection, "email" | "label">,
): string => {
  const source = (row.email ?? row.label).split("@")[0] ?? "";
  const words = source.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const letters =
    words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : source.slice(0, 2);
  return letters.toUpperCase() || "?";
};

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const hasCloudLogin = (row: EngineConnection): boolean =>
  (row.places ?? []).some((place) => place.kind === "cloud");

type ReusableRegistration = ChatGptSharedRegistration & { who?: string };

const reusableChatGptRegistrations = (
  settings: EngineSettings | undefined,
): ReusableRegistration[] => {
  const known = new Set(
    (settings?.connections ?? []).flatMap((row) =>
      row.provider === "chatgpt" && row.clientId ? [row.clientId] : [],
    ),
  );
  const result: ReusableRegistration[] = [];
  for (const registration of settings?.chatGptRegistrations ?? []) {
    if (known.has(registration.clientId)) continue;
    known.add(registration.clientId);
    result.push({
      ...registration,
      who: registration.email ?? registration.name,
    });
  }
  return result;
};

export function EngineAccountsSettings() {
  const colors = useColors();
  const t = useT();
  const bottomInset = useTabBottomInset();
  const styles = useMemo(() => makeStyles(colors), [colors]);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[
        styles.content,
        { paddingBottom: 32 + bottomInset },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.header}>
        <View style={styles.headerCopy}>
          <Text style={styles.title} numberOfLines={1}>
            {t("mobile.engineAccounts.title")}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {t("mobile.engineAccounts.subtitle")}
          </Text>
        </View>
      </View>
      <EngineAccountsSections />
    </ScrollView>
  );
}

export function EngineAccountSection({
  provider,
  embedded = false,
}: {
  provider: EngineProvider | "stella";
  embedded?: boolean | "panel";
}) {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const settingsStyles = useMemo(() => makeSettingsStyles(colors), [colors]);
  const { value: settings } = useBackendView("engines.get", {});
  const section = SECTIONS.find((entry) => entry.provider === provider);
  if (!section) return null;
  return (
    <ProviderSection
      section={section}
      settings={settings}
      styles={styles}
      settingsStyles={settingsStyles}
      colors={colors}
      showHeader={false}
      embedded={embedded}
    />
  );
}

export function EngineAccountsSections() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const settingsStyles = useMemo(() => makeSettingsStyles(colors), [colors]);
  const { value: settings } = useBackendView("engines.get", {});
  return (
    <>
      {SECTIONS.map((section) => (
        <ProviderSection
          key={section.provider}
          section={section}
          settings={settings}
          styles={styles}
          settingsStyles={settingsStyles}
          colors={colors}
        />
      ))}
    </>
  );
}

/**
 * Whether ChatGPT refused the sign-in's code: servers from e7bfc1001e on answer with reason
 * `chatgpt_code_refused` (contracts engines.ts CHATGPT_CODE_REFUSED_REASON); older ones say the
 * sign-in has ended (chatgpt-siwc.ts chatGptErrorFrom).
 */
const CODE_REFUSED_REASON = "chatgpt_code_refused";
const codeRefused = (error: unknown, message: string): boolean =>
  (error as { reason?: unknown } | null | undefined)?.reason === CODE_REFUSED_REASON ||
  /sign-in has ended/iu.test(message);

/**
 * What Start again signs in to after a pasted sign-in failed: the registration ChatGPT issued (the
 * address's `client_id`). Servers before e7bfc1001e saved it as a "Sign in again" account (signed
 * in to by `accountId`); later ones keep only the registration (`clientId`).
 */
const chatGptRetryFor = async (
  pasted: string,
  error: unknown,
): Promise<{ accountId: string } | { clientId: string } | null> => {
  const clientId = /[?&]client_id=([A-Za-z0-9_-]+)/u.exec(pasted)?.[1];
  if (!clientId) return null;
  // A server that names the refusal saves no account for it.
  if ((error as { reason?: unknown } | null | undefined)?.reason === CODE_REFUSED_REASON) {
    return { clientId };
  }
  const settings = await new Promise<EngineSettings | null>((resolve) => {
    let done = false;
    let stop: (() => void) | undefined;
    const finish = (value: EngineSettings | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 4000);
    try {
      stop = getBackendClient().watch("engines.get", {}, (value) => finish(value), () => finish(null));
    } catch {
      finish(null);
    }
    if (done) stop?.();
  });
  const accountId = settings?.connections.find(
    (row) => row.provider === "chatgpt" && row.clientId === clientId,
  )?.accountId;
  return accountId ? { accountId } : { clientId };
};

export type EngineConnectOptions = {
  accountId?: string;
  enablePlanUsage?: boolean;
  clientId?: string;
  email?: string;
  deviceId?: string;
};

export function useEngineConnect(
  provider: EngineProvider,
  { onConnected }: { onConnected?: () => void } = {},
) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [connectId, setConnectId] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [clipboardReady, setClipboardReady] = useState(false);
  const [manualEntry, setManualEntry] = useState(false);
  const onConnectedRef = useRef(onConnected);
  const session = authClient.useSession();
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = session.data?.user?.id ?? null;
  const authorizeUrl = useRef<string | null>(null);
  const lastOptions = useRef<EngineConnectOptions>({});
  const attemptDevice = useRef<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  onConnectedRef.current = onConnected;

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      await action();
      return true;
    } catch (error) {
      Alert.alert(
        t("mobile.engineAccounts.errorTitle"),
        errorMessage(error, t("mobile.engineAccounts.errorBody")),
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * `hasStringAsync` answers from the pasteboard's declared types without
   * reading it, so it never trips iOS's "Allow Paste?" banner.
   */
  const refreshClipboardCandidate = useCallback(async () => {
    const has = await Clipboard.hasStringAsync().catch(() => false);
    setClipboardReady(has);
  }, []);

  const openAuthorizePage = async (url: string) => {
    await WebBrowser.openBrowserAsync(url, {
      presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
    });
    await refreshClipboardCandidate();
  };

  const resetAttempt = () => {
    authorizeUrl.current = null;
    attemptDevice.current = null;
    setTarget(null);
    setConnectId(null);
    setPasted("");
    setManualEntry(false);
    setClipboardReady(false);
  };

  const abandon = (attempt: string) => {
    const client = getBackendClient();
    const deviceId = attemptDevice.current;
    void (
      provider === "chatgpt"
        ? client.call("engines.cancelConnect", { connectId: attempt })
        : deviceId
          ? client.call("engines.cancelClaudeDeviceLogin", { deviceId, loginId: attempt })
          : client.call("engines.cancelClaudeCloudLogin", { loginId: attempt })
    ).catch(() => {});
  };

  /** `fallback`: what to start instead when the server refuses `options` (a registration it doesn't know). */
  const startConnect = (options: EngineConnectOptions = {}, fallback?: EngineConnectOptions) =>
    void run(async () => {
      lastOptions.current = options;
      setPasted("");
      setManualEntry(false);
      if (provider === "chatgpt") {
        const startChatGpt = (picked: EngineConnectOptions) =>
          getBackendClient().call("engines.startConnect", {
            provider: "chatgpt",
            ...(picked.accountId ? { accountId: picked.accountId } : {}),
            ...(picked.clientId ? { clientId: picked.clientId } : {}),
            ...(picked.enablePlanUsage ? { enablePlanUsage: true } : {}),
          });
        const started = await startChatGpt(options).catch((error: unknown) => {
          if (!fallback) throw error;
          lastOptions.current = fallback;
          return startChatGpt(fallback);
        });
        authorizeUrl.current = started.authorizeUrl;
        setConnectId(started.connectId);
        await openAuthorizePage(started.authorizeUrl);
        return;
      }
      const started = options.deviceId
        ? await getBackendClient().call("engines.startClaudeDeviceLogin", {
            deviceId: options.deviceId,
            ...(options.email ? { email: options.email } : {}),
          })
        : await getBackendClient().call(
            "engines.startClaudeCloudLogin",
            options.email ? { email: options.email } : {},
          );
      authorizeUrl.current = started.authorizeUrl;
      attemptDevice.current = options.deviceId ?? null;
      setTarget(options.deviceId ?? null);
      setConnectId(started.loginId);
      await openAuthorizePage(started.authorizeUrl);
    });

  const finishChatGpt = (attempt: string, input: string) => {
    void (async () => {
      setBusy(true);
      try {
        const result = await getBackendClient().call("engines.finishConnect", {
          connectId: attempt,
          pastedInput: input,
        });
        resetAttempt();
        onConnectedRef.current?.();
        if (result.planUsage) {
          await announceChatGptPlanUse(t);
        } else {
          Alert.alert(
            t("mobile.engineAccounts.statusPlanUsageOff"),
            t("mobile.engineAccounts.planUsageOffBody"),
          );
        }
      } catch (error) {
        // The attempt is spent either way (the server drops it once it reads the address). When
        // ChatGPT issued a registration but then refused the code (what it does for an account
        // whose plan can't be shared), starting again must sign in to that registration: ChatGPT
        // then says plainly whether the plan can be used, instead of a new registration failing
        // the same way.
        const registered = await chatGptRetryFor(input, error);
        resetAttempt();
        const message = errorMessage(error, t("mobile.engineAccounts.errorBody"));
        Alert.alert(
          t("mobile.engineAccounts.errorTitle"),
          codeRefused(error, message) ? t("mobile.engineAccounts.chatgptNotAccepted") : message,
          [
            { text: t("mobile.common.cancel"), style: "cancel" },
            {
              text: t("mobile.engineAccounts.startAgain"),
              // A server before e7bfc1001e that doesn't know the registration (its "Sign in
              // again" account is gone) refuses it: start a new one instead.
              onPress: () =>
                registered && "clientId" in registered
                  ? startConnect(registered, lastOptions.current)
                  : startConnect(registered ?? lastOptions.current),
            },
          ],
        );
      } finally {
        setBusy(false);
      }
    })();
  };

  const finishClaude = (attempt: string, code: string) => {
    void (async () => {
      setBusy(true);
      try {
        const deviceId = attemptDevice.current;
        if (deviceId) {
          await getBackendClient().call("engines.finishClaudeDeviceLogin", {
            deviceId,
            loginId: attempt,
            code,
          });
        } else {
          await getBackendClient().call("engines.finishClaudeCloudLogin", {
            loginId: attempt,
            code,
          });
        }
        resetAttempt();
        onConnectedRef.current?.();
        void announceClaudeSync(t, userIdRef.current);
      } catch (error) {
        Alert.alert(
          t("mobile.engineAccounts.errorTitle"),
          errorMessage(error, t("mobile.engineAccounts.errorBody")),
          [
            {
              text: t("mobile.common.cancel"),
              style: "cancel",
              onPress: () => {
                abandon(attempt);
                resetAttempt();
              },
            },
            {
              text: t("mobile.engineAccounts.startAgain"),
              onPress: () => {
                abandon(attempt);
                resetAttempt();
                startConnect(lastOptions.current);
              },
            },
          ],
        );
      } finally {
        setBusy(false);
      }
    })();
  };

  const submitConnect = (input: string) => {
    const value = input.trim();
    if (!connectId || !value) return;
    if (provider === "chatgpt") finishChatGpt(connectId, value);
    else finishClaude(connectId, value);
  };

  const finishConnect = () => submitConnect(pasted);

  const cancelConnect = () => {
    if (connectId) abandon(connectId);
    resetAttempt();
  };

  const pasteFromClipboard = async () => {
    const clip = await Clipboard.getStringAsync().catch(() => "");
    if (clip) setPasted(clip.trim());
  };

  const connectFromClipboard = () => {
    void (async () => {
      const clip = (await Clipboard.getStringAsync().catch(() => "")).trim();
      if (!clip) {
        setClipboardReady(false);
        setManualEntry(true);
        return;
      }
      setPasted(clip);
      submitConnect(clip);
    })();
  };

  const revealManualEntry = () => setManualEntry(true);

  const reopenAuthorizePage = () => {
    const url = authorizeUrl.current;
    if (url) void run(() => openAuthorizePage(url));
  };

  return {
    busy,
    connectId,
    target,
    pasted,
    setPasted,
    run,
    startConnect,
    finishConnect,
    cancelConnect,
    pasteFromClipboard,
    clipboardReady,
    manualEntry,
    revealManualEntry,
    connectFromClipboard,
    refreshClipboardCandidate,
    reopenAuthorizePage,
  };
}

type RowAction = {
  id: string;
  title: string;
  systemImage: NonNullable<NativeMenuItem["systemImage"]>;
  destructive?: boolean;
  onPress: () => void;
};

function ProviderSection({
  section,
  settings,
  styles,
  settingsStyles,
  colors,
  showHeader = true,
  embedded = false,
}: {
  section: Section;
  settings: EngineSettings | undefined;
  styles: ReturnType<typeof makeStyles>;
  settingsStyles: ReturnType<typeof makeSettingsStyles>;
  colors: Colors;
  showHeader?: boolean;
  embedded?: boolean | "panel";
}) {
  const panel = embedded === "panel";
  const t = useT();
  const connect = useEngineConnect(section.provider);
  const {
    busy,
    connectId,
    pasted,
    setPasted,
    run,
    startConnect,
    finishConnect,
    cancelConnect,
    clipboardReady,
    manualEntry,
    refreshClipboardCandidate,
  } = connect;

  useEffect(() => {
    if (!connectId) return;
    void refreshClipboardCandidate();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshClipboardCandidate();
    });
    return () => sub.remove();
  }, [connectId, refreshClipboardCandidate]);

  const cancelRef = useRef(cancelConnect);
  cancelRef.current = cancelConnect;
  useEffect(() => () => cancelRef.current(), []);

  const showField = manualEntry || !clipboardReady || pasted.trim().length > 0;
  const accounts = (settings?.connections ?? []).filter(
    (row) => row.provider === section.provider,
  );
  const chatgpt = section.provider === "chatgpt";
  const registrations = chatgpt ? reusableChatGptRegistrations(settings) : [];

  const switchToAccount = (row: EngineConnection) => {
    tapLight();
    void run(() =>
      getBackendClient().call("engines.setActiveAccount", {
        provider: section.provider,
        accountId: row.accountId,
      }),
    );
  };

  const canUse = (row: EngineConnection): boolean =>
    !row.active && isEngineConnectionUsable(row);

  const confirm = (
    title: string,
    body: string,
    actionLabel: string,
    action: () => Promise<unknown>,
  ) => {
    Alert.alert(title, body, [
      { text: t("mobile.common.cancel"), style: "cancel" },
      {
        text: actionLabel,
        style: "destructive",
        onPress: () => void run(action),
      },
    ]);
  };

  const signOutChatGpt = (row: EngineConnection) => {
    const name = row.email ?? row.label;
    confirm(
      t("mobile.engineAccounts.signOutTitle", { name }),
      t("mobile.engineAccounts.signOutBody"),
      t("mobile.engineAccounts.signOut"),
      async () => {
        const result = await getBackendClient().call("engines.disconnect", {
          provider: "chatgpt",
          accountId: row.accountId,
        });
        if (result && !result.revoked) {
          Alert.alert(
            t("mobile.engineAccounts.statusSignedOut"),
            t("mobile.engineAccounts.revokeUnconfirmed"),
          );
        }
      },
    );
  };

  const signOutClaudeCloud = (row: EngineConnection) => {
    const name = row.email ?? row.label;
    confirm(
      t("mobile.engineAccounts.signOutCloudTitle", { name }),
      t("mobile.engineAccounts.signOutCloudBody"),
      t("mobile.engineAccounts.signOutCloud"),
      () =>
        getBackendClient().call("engines.signOutClaudeCloud", {
          accountId: row.accountId,
        }),
    );
  };

  const remove = (row: EngineConnection) => {
    const name = row.email ?? row.label;
    confirm(
      t("mobile.engineAccounts.removeTitle", { name }),
      chatgpt
        ? t("mobile.engineAccounts.removeBody")
        : t("mobile.engineAccounts.removeClaudeBody"),
      t("mobile.engineAccounts.remove"),
      () =>
        getBackendClient().call("engines.disconnect", {
          provider: section.provider,
          accountId: row.accountId,
          ...(chatgpt ? { forget: true } : {}),
        }),
    );
  };

  const rowActions = (row: EngineConnection): RowAction[] => {
    const actions: RowAction[] = [];
    if (canUse(row)) {
      actions.push({
        id: "use",
        title: t("mobile.engineAccounts.useAccount"),
        systemImage: "checkmark.circle",
        onPress: () => switchToAccount(row),
      });
    }
    if (!chatgpt) {
      if (!hasCloudLogin(row)) {
        actions.push({
          id: "sign-in-cloud",
          title: t("mobile.engineAccounts.signInCloud"),
          systemImage: "icloud",
          onPress: () => startConnect(row.email ? { email: row.email } : {}),
        });
      } else {
        actions.push({
          id: "sign-out-cloud",
          title: t("mobile.engineAccounts.signOutCloud"),
          systemImage: "icloud.slash",
          destructive: true,
          onPress: () => signOutClaudeCloud(row),
        });
      }
    }
    if (chatgpt && row.status) {
      actions.push({
        id: "sign-in-again",
        title: t("mobile.engineAccounts.signInAgain"),
        systemImage: "arrow.clockwise",
        onPress: () => startConnect({ accountId: row.accountId }),
      });
    }
    if (chatgpt && !row.status && row.planUsage === false) {
      actions.push({
        id: "enable-plan-usage",
        title: t("mobile.engineAccounts.enablePlanUsage"),
        systemImage: "checkmark.shield",
        onPress: () =>
          startConnect({ accountId: row.accountId, enablePlanUsage: true }),
      });
    }
    if (chatgpt && !row.status) {
      actions.push({
        id: "sign-out",
        title: t("mobile.engineAccounts.signOut"),
        systemImage: "rectangle.portrait.and.arrow.right",
        destructive: true,
        onPress: () => signOutChatGpt(row),
      });
    }
    actions.push({
      id: "remove",
      title: t("mobile.engineAccounts.remove"),
      systemImage: "trash",
      destructive: true,
      onPress: () => remove(row),
    });
    return actions;
  };

  const placesText = (row: EngineConnection): string => {
    const places = [...(row.places ?? [])].sort(
      (a, b) => (a.kind === "cloud" ? 0 : 1) - (b.kind === "cloud" ? 0 : 1),
    );
    if (places.length === 0) return t("mobile.engineAccounts.notSignedIn");
    const names = places.map((place) =>
      place.kind === "cloud"
        ? t("mobile.engineAccounts.placeCloud")
        : (place.deviceName ?? t("mobile.engineAccounts.placeComputer")),
    );
    return t("mobile.engineAccounts.signedInOn", { places: names.join(", ") });
  };

  const rowSubtitle = (row: EngineConnection): string | undefined => {
    if (!chatgpt) {
      return [row.plan, placesText(row)].filter(Boolean).join(" · ");
    }
    if (row.status === "signed_out")
      return t("mobile.engineAccounts.statusSignedOut");
    if (row.status === "reauth_required")
      return t("mobile.engineAccounts.statusReauth");
    if (row.planUsage === false)
      return t("mobile.engineAccounts.statusPlanUsageOff");
    return row.plan;
  };

  const openFallbackMenu = (row: EngineConnection) => {
    Alert.alert(row.email ?? row.label, undefined, [
      ...rowActions(row).map((action) => ({
        text: action.title,
        ...(action.destructive ? { style: "destructive" as const } : {}),
        onPress: action.onPress,
      })),
      { text: t("mobile.common.cancel"), style: "cancel" as const },
    ]);
  };

  const claudeTargetName = connect.target
    ? (settings?.claude?.places.find(
        (place) => place.kind === "device" && place.deviceId === connect.target,
      )?.deviceName ?? t("settings.engineAccounts.claude.otherComputer"))
    : null;

  return (
    <View style={embedded ? null : settingsStyles.section}>
      {showHeader ? (
        <Text style={settingsStyles.sectionLabel}>{t(section.titleKey)}</Text>
      ) : null}
      {!chatgpt ? (
        <View style={panel ? null : [settingsStyles.group, styles.claudeCard]}>
          <ClaudeAccountsPanel
            settings={settings}
            busy={busy}
            connecting={connectId !== null}
            run={run}
            startConnect={startConnect}
            onRemove={remove}
            onSignOutCloud={signOutClaudeCloud}
          />
        </View>
      ) : (
      <View
        style={
          panel ? null : embedded ? styles.embeddedGroup : settingsStyles.group
        }
      >
        {accounts.map((row, index) => {
          const name = row.email ?? row.name ?? row.label;
          const sub = rowSubtitle(row);
          const warn = chatgpt && !isEngineConnectionUsable(row);
          return (
            <Pressable
              key={row.accountId}
              onPress={() => (canUse(row) ? switchToAccount(row) : undefined)}
              disabled={busy}
              accessibilityRole="button"
              accessibilityState={{ selected: row.active }}
              accessibilityLabel={
                row.active
                  ? `${name}, ${t("mobile.engineAccounts.active")}`
                  : name
              }
              style={({ pressed }) => [
                settingsStyles.row,
                panel && styles.panelRow,
                index > 0 && !panel && settingsStyles.rowDivider,
                pressed &&
                  !row.active &&
                  (panel ? styles.pressed : settingsStyles.rowPressed),
              ]}
            >
              {panel ? null : (
                <View style={styles.avatar}>
                  <Text style={styles.avatarText}>{accountInitials(row)}</Text>
                </View>
              )}
              <View style={settingsStyles.rowCopy}>
                <Text
                  style={[settingsStyles.rowLabel, panel && styles.panelLabel]}
                  numberOfLines={1}
                >
                  {name}
                </Text>
                {sub ? (
                  <Text
                    style={[settingsStyles.rowSub, warn ? styles.warn : null]}
                    numberOfLines={2}
                  >
                    {sub}
                  </Text>
                ) : null}
              </View>
              {row.active ? (
                panel ? (
                  <View style={styles.panelActive} />
                ) : (
                  <Icon name="check" size={20} color={colors.accent} />
                )
              ) : null}
              {Platform.OS === "ios" ? (
                <NativeMenu
                  label={
                    <Icon
                      name="more-horizontal"
                      size={18}
                      color={colors.textMuted}
                    />
                  }
                  accessibilityLabel={t("mobile.engineAccounts.moreLabel", {
                    name,
                  })}
                  width={40}
                  height={36}
                  circular
                  disabled={busy}
                  items={rowActions(row).map((action, actionIndex) => ({
                    id: action.id,
                    title: action.title,
                    systemImage: action.systemImage,
                    separatorBefore: actionIndex > 0 && action.destructive,
                    onPress: action.onPress,
                  }))}
                  onFallbackPress={() => openFallbackMenu(row)}
                />
              ) : (
                <Pressable
                  onPress={() => openFallbackMenu(row)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t("mobile.engineAccounts.moreLabel", {
                    name,
                  })}
                >
                  <Icon
                    name="more-horizontal"
                    size={18}
                    color={colors.textMuted}
                  />
                </Pressable>
              )}
            </Pressable>
          );
        })}
        {registrations.map((registration, index) => (
          <Pressable
            key={registration.clientId}
            onPress={() => startConnect({ clientId: registration.clientId })}
            disabled={busy || connectId !== null}
            accessibilityRole="button"
            style={({ pressed }) => [
              settingsStyles.row,
              panel && styles.panelRow,
              (accounts.length > 0 || index > 0) &&
                !panel &&
                settingsStyles.rowDivider,
              pressed && (panel ? styles.pressed : settingsStyles.rowPressed),
              (busy || connectId !== null) && settingsStyles.rowDisabled,
            ]}
          >
            <View
              style={[
                styles.avatar,
                styles.addAvatar,
                panel && styles.panelHidden,
              ]}
            >
              {registration.who ? (
                <Text style={styles.avatarText}>
                  {accountInitials({
                    email: registration.email,
                    label: registration.who,
                  })}
                </Text>
              ) : (
                <Icon name="message-square" size={16} color={colors.text} />
              )}
            </View>
            <Text
              style={[
                settingsStyles.rowLabel,
                styles.flexLabel,
                panel && styles.panelLabel,
              ]}
              numberOfLines={1}
            >
              {registration.who
                ? t("mobile.engineAccounts.continueAsChatgpt", {
                    name: registration.who,
                  })
                : t("mobile.engineAccounts.continueWithChatgpt")}
            </Text>
          </Pressable>
        ))}
        {panel ? (
          <Pressable
            onPress={() => startConnect()}
            disabled={busy || connectId !== null}
            accessibilityRole="button"
            accessibilityLabel={t(section.connectKey)}
            style={({ pressed }) => [
              settingsStyles.row,
              styles.panelRow,
              (pressed || busy || connectId !== null) && styles.pressed,
            ]}
          >
            <Text
              style={[
                settingsStyles.rowLabel,
                styles.flexLabel,
                styles.panelLabel,
                styles.panelAddLabel,
              ]}
            >
              {t(section.connectKey)}
            </Text>
            <View style={styles.panelAddButton}>
              <GlassIconButton
                icon="plus"
                size={36}
                iconSize={16}
                onPress={() => startConnect()}
                disabled={busy || connectId !== null}
                accessibilityLabel={t(section.connectKey)}
                accessibilityHidden
              />
            </View>
          </Pressable>
        ) : (
          <Pressable
            onPress={() => startConnect()}
            disabled={busy || connectId !== null}
            accessibilityRole="button"
            style={({ pressed }) => [
              settingsStyles.row,
              accounts.length + registrations.length > 0 &&
                settingsStyles.rowDivider,
              pressed && settingsStyles.rowPressed,
              (busy || connectId !== null) && settingsStyles.rowDisabled,
            ]}
          >
            <View style={[styles.avatar, styles.addAvatar]}>
              <Icon name="plus" size={18} color={colors.text} />
            </View>
            <Text style={settingsStyles.rowLabel}>{t(section.connectKey)}</Text>
          </Pressable>
        )}
      </View>
      )}

      {connectId ? (
        <View
          style={[
            styles.pasteStep,
            panel
              ? styles.panelPasteStep
              : [settingsStyles.group, settingsStyles.groupGap, styles.pasteCard],
            embedded === true && styles.embeddedPasteCard,
          ]}
        >
          {chatgpt ? (
            <Text style={settingsStyles.rowSub}>
              {t("mobile.engineAccounts.pasteHintChatgpt")}
            </Text>
          ) : (
            <Text style={settingsStyles.rowSub}>
              {claudeTargetName
                ? t("settings.engineAccounts.claudeLogin.whereDevice", {
                    place: claudeTargetName,
                  })
                : t("settings.engineAccounts.claudeLogin.whereCloud")}
            </Text>
          )}
          {showField ? (
            <LineField
              value={pasted}
              onChangeText={setPasted}
              placeholder={
                chatgpt
                  ? t("mobile.engineAccounts.pastePlaceholderUrl")
                  : t("mobile.engineAccounts.pastePlaceholder")
              }
              accessibilityLabel={
                chatgpt
                  ? t("mobile.engineAccounts.pastePlaceholderUrl")
                  : t("mobile.engineAccounts.pastePlaceholder")
              }
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              autoFocus={manualEntry}
              multiline
              submitBehavior="blurAndSubmit"
              returnKeyType="done"
              onSubmitEditing={() => {
                if (pasted.trim()) finishConnect();
              }}
              style={styles.pasteInput}
            />
          ) : null}
          <PrimaryButton
            label={t("mobile.engineAccounts.finish")}
            busy={busy}
            disabled={showField && !pasted.trim()}
            onPress={showField ? finishConnect : connect.connectFromClipboard}
          />
          <View style={styles.pasteLinks}>
            <TextAction
              label={
                chatgpt
                  ? t("mobile.engineAccounts.openChatgptAgain")
                  : t("mobile.engineAccounts.openClaudeAgain")
              }
              icon="external-link"
              tone="muted"
              disabled={busy}
              onPress={connect.reopenAuthorizePage}
            />
            <TextAction
              label={t("mobile.common.cancel")}
              tone="muted"
              disabled={busy}
              onPress={cancelConnect}
            />
          </View>
        </View>
      ) : null}

      {chatgpt && accounts.length > 0 ? (
        <View
          style={
            panel
              ? null
              : embedded
                ? styles.embeddedGroup
                : [settingsStyles.group, settingsStyles.groupGap]
          }
        >
          <Pressable
            onPress={openChatGptUsage}
            accessibilityRole="link"
            style={({ pressed }) => [
              settingsStyles.row,
              panel && styles.panelRow,
              pressed && (panel ? styles.pressed : settingsStyles.rowPressed),
            ]}
          >
            <Text
              style={[
                settingsStyles.rowLabel,
                styles.flexLabel,
                panel && styles.panelLabel,
              ]}
            >
              {t("mobile.engineAccounts.manageUsage")}
            </Text>
            <Icon name="arrow-up-right" size={16} color={colors.textMuted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    screen: { flex: 1 },
    content: { paddingTop: 8 },
    header: {
      alignItems: "center",
      flexDirection: "row",
      gap: 8,
      marginBottom: 4,
    },
    pressed: { opacity: 0.55 },
    headerCopy: { flex: 1 },
    title: {
      color: colors.text,
      fontFamily: fonts.display.semiBold,
      fontSize: 22,
      letterSpacing: -1,
    },
    subtitle: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12,
      marginTop: 1,
    },
    avatar: {
      alignItems: "center",
      backgroundColor: colors.background,
      borderRadius: 20,
      height: 40,
      justifyContent: "center",
      width: 40,
    },
    addAvatar: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    avatarText: {
      color: colors.text,
      fontFamily: fonts.sans.medium,
      fontSize: 14,
    },
    warn: { color: colors.danger },
    pasteStep: { gap: 14 },
    pasteCard: { padding: 16 },
    panelPasteStep: { paddingBottom: 8, paddingTop: 4 },
    pasteInput: { paddingTop: 12 },
    pasteLinks: {
      columnGap: 20,
      flexDirection: "row",
      flexWrap: "wrap",
      rowGap: 2,
    },
    sectionNote: { marginTop: 8, paddingHorizontal: 16 },
    embeddedGroup: {
      borderTopColor: fadeHex(colors.border, 0.8),
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    embeddedPasteCard: { marginBottom: 12, marginHorizontal: 12, marginTop: 0 },
    panelRow: { paddingHorizontal: 0 },
    panelHidden: { display: "none" },
    panelActive: {
      backgroundColor: colors.accent,
      borderRadius: 3,
      height: 6,
      width: 6,
    },
    panelAddLabel: { color: colors.textMuted },
    panelAddButton: { alignItems: "center", width: 40 },
    panelLabel: {
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
    },
    flexLabel: { flex: 1 },
    claudeCard: { paddingHorizontal: 16, paddingVertical: 8 },
  });
