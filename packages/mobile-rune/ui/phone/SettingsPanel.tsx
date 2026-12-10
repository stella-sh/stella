import { memo, useEffect, useState } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useServerFeature } from "@/platform/backend/server-discovery";
import { useT } from "@/shared/i18n";
import { AccountIdentity, AccountPageBody, accountPageTitle, AppSection, MoreSection, SignOutRow, useAccountActions, type AccountPage } from "./account/AccountSections";
import { useAiPlansSummary } from "./account/AiPlansPage";
import { FeedbackSheet } from "./account/FeedbackSheet";
import { SubscriptionSummaryCard } from "./account/SubscriptionPage";
import { accountsEngine, BrainSection, EngineAccountRow, ThinkingRow } from "./chat-settings/BrainSection";
import { usePhoneDestination } from "./chat-settings/destination";
import { EngineAccountSection } from "./chat-settings/EngineAccounts";
import { PlaceSwitcher } from "./chat-settings/PlaceSwitcher";
import { ProviderMark } from "./chat-settings/ProviderMark";
import { BrainPage, ProvidersPage } from "./chat-settings/ProviderPages";
import { useModelSettings, type ModelSettings } from "./chat-settings/use-model-settings";
import type { PhoneInsets } from "./insets";
import { DrawerPage, DrawerTitle, Hairline, NavRow, PanelPageHeader, Rise, SectionLabel, tapLight } from "./kit";
import { takeAccountPage, useAccountPageRequest, useDrawerBack, useDrawerSubpage } from "./nav";
import { useWarmMount } from "./stage";

// The drawer at the end, everything that was split between the account drawer and chat settings
// before the start drawer became Messages: "Settings", who is signed in and the plan, then the
// chat's own settings (where Stella works, the model, Thinking, the engine's account), then the
// App group, the "More" fold and Sign out. One router holds every page behind them.

type Route =
  | { name: "root" }
  | { name: "account"; page: AccountPage }
  | { name: "providers" }
  | { name: "accounts" }
  | { name: "brain"; id: string; from: "root" | "providers" };

const ROOT: Route = { name: "root" };

export const SettingsPanel = memo(function SettingsPanel({ showing, open, insets }: { showing: boolean; open: boolean; width: number; insets: PhoneInsets }) {
  return useWarmMount(showing) ? <SettingsPages showing={showing} open={open} insets={insets} /> : null;
});

/** The chat's model settings, while the phone works through a signed-in account (a paired computer has none here). */
function useChatModelSettings(): ModelSettings | null {
  const { hasConnectedAccount, cacheScope, identityRevision } = useAuthSessionState();
  const destination = usePhoneDestination();
  const scope = hasConnectedAccount && destination.kind === "account" ? `${cacheScope}:${identityRevision ?? 0}` : null;
  const modelSettings = useModelSettings(scope, destination);
  return scope ? modelSettings : null;
}

function SettingsPages({ showing, open, insets }: { showing: boolean; open: boolean; insets: PhoneInsets }) {
  const t = useT();
  const [route, setRoute] = useState<Route>(ROOT);
  const [forward, setForward] = useState(true);
  const [moved, setMoved] = useState(false);
  const [more, setMore] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [firstMount] = useState(open);
  if (!showing && (route.name !== "root" || moved || more)) {
    setRoute(ROOT);
    setMoved(false);
    setMore(false);
  }

  const { user, hasConnectedAccount } = useAuthSessionState();
  const settings = useChatModelSettings();
  const accountsFor = settings ? accountsEngine(settings) : null;

  const go = (next: Route, ahead = true) => {
    tapLight();
    setMoved(true);
    setForward(ahead);
    setRoute(next);
  };
  const back = () => go(route.name === "brain" && route.from === "providers" ? { name: "providers" } : ROOT, false);

  const asked = useAccountPageRequest();
  useEffect(() => {
    if (!asked || !showing) return;
    const next = takeAccountPage();
    if (!next) return;
    setMoved(true);
    setForward(true);
    setRoute({ name: "account", page: next });
  }, [asked, showing]);

  // A chat page needs the model settings (gone when the phone moves to a paired computer or signs
  // out), and the engine's Accounts page an engine with accounts.
  const shown: Route =
    (route.name === "providers" || route.name === "brain" || route.name === "accounts") && !settings ? ROOT : route.name === "accounts" && !accountsFor ? ROOT : route;
  const onRoot = shown.name === "root";
  useDrawerBack("settings", open && !onRoot, back);
  useDrawerSubpage("settings", !onRoot);

  const key = shown.name === "account" ? `account-${shown.page}` : shown.name === "brain" ? `brain-${shown.id}` : shown.name;
  const brain = shown.name === "brain" && settings ? settings.brains.find((entry) => entry.id === shown.id) : undefined;
  const mark = shown.name === "brain" ? brain?.mark : shown.name === "accounts" ? (accountsFor ?? undefined) : undefined;
  const title =
    shown.name === "account"
      ? accountPageTitle(t, shown.page)
      : shown.name === "providers"
        ? t("mobile.settings.providers")
        : shown.name === "accounts"
          ? t("settings.engineAccounts.accountsLabel")
          : (brain?.label ?? "");

  return (
    <col grow={1} minH={0} w="full">
      {/* Stays mounted under a page, so coming back finds it where it was scrolled to. */}
      <DrawerPage key="root" id="phone-settings-root" insets={insets} hidden={!onRoot}>
        <SettingsRoot
          open={open}
          fromClosed={firstMount}
          settings={settings}
          accountsFor={accountsFor}
          more={more}
          onMore={() => {
            tapLight();
            setMore((m) => !m);
          }}
          go={go}
          onFeedback={() => setFeedbackOpen(true)}
        />
      </DrawerPage>
      {onRoot ? null : (
        <DrawerPage key={`page:${key}`} id={`phone-settings-${key}`} insets={insets} enter={forward ? "right" : "left"}>
          <PanelPageHeader backLabel={t("mobile.common.back")} onBack={back} title={title} mark={mark ? <ProviderMark provider={mark} size={28} /> : undefined} />
          {shown.name === "account" ? <AccountPageBody page={shown.page} showing={showing} signedIn={Boolean(user) && hasConnectedAccount} /> : null}
          {shown.name === "providers" && settings ? <ProvidersPage settings={settings} onOpenBrain={(id) => go({ name: "brain", id, from: "providers" })} /> : null}
          {shown.name === "accounts" && accountsFor ? <EngineAccountSection provider={accountsFor} inUse /> : null}
          {shown.name === "brain" && settings ? <BrainPage settings={settings} brainId={shown.id} /> : null}
        </DrawerPage>
      )}
      <FeedbackSheet open={feedbackOpen} insets={insets} onClose={() => setFeedbackOpen(false)} />
    </col>
  );
}

function SettingsRoot({
  open,
  fromClosed,
  settings,
  accountsFor,
  more,
  onMore,
  go,
  onFeedback,
}: {
  open: boolean;
  fromClosed: boolean;
  settings: ModelSettings | null;
  accountsFor: ReturnType<typeof accountsEngine>;
  more: boolean;
  onMore: () => void;
  go: (next: Route) => void;
  onFeedback: () => void;
}) {
  const t = useT();
  const { user } = useAuthSessionState();
  const billing = useServerFeature("billing");
  const signedIn = Boolean(user);
  const aiPlans = useAiPlansSummary(signedIn);
  const actions = useAccountActions();
  const openAccount = (page: AccountPage) => go({ name: "account", page });

  let i = 0;

  return (
    <>
      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <DrawerTitle>{t("mobile.settings.title")}</DrawerTitle>
      </Rise>

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <box h={22} />
        <AccountIdentity />
      </Rise>

      {signedIn && billing ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <SubscriptionSummaryCard onPress={() => openAccount("subscription")} />
        </Rise>
      ) : null}

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={18} />
          <NavRow id="phone-account-ai-plans" label={t("settings.tabs.ai")} trailing={aiPlans} chevron onPress={() => openAccount("ai-plans")} />
        </Rise>
      ) : null}

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={20} />
        <SectionLabel>{t("mobile.settings.computer.sectionLabel")}</SectionLabel>
        <PlaceSwitcher />
      </Rise>

      {settings ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={20} />
          <BrainSection settings={settings} active={open} onOpenProviders={() => go({ name: "providers" })} onOpenBrain={(id) => go({ name: "brain", id, from: "root" })} />
        </Rise>
      ) : null}

      {settings?.supportsEffortSelection ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={20} />
          <ThinkingRow settings={settings} />
        </Rise>
      ) : null}

      {accountsFor ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={20} />
          <EngineAccountRow provider={accountsFor} onPress={() => go({ name: "accounts" })} />
        </Rise>
      ) : null}

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={20} />
        <AppSection onOpen={openAccount} />
      </Rise>

      <Rise i={i++} open={open} fromClosed={fromClosed}>
        <Hairline space={20} />
        <MoreSection more={more} onMore={onMore} onOpen={openAccount} onFeedback={onFeedback} actions={actions} />
      </Rise>

      {signedIn ? (
        <Rise i={i++} open={open} fromClosed={fromClosed}>
          <Hairline space={20} />
          <SignOutRow actions={actions} />
        </Rise>
      ) : null}
    </>
  );
}