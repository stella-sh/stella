import { useEffect, useRef, useState, type ReactNode } from "react";
import { openSignOutDialog } from "@/global/auth/SignOutDialog";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { aiSignIn, type AiPlan } from "@/global/ai-accounts/ai-sign-in-store";
import { PLAN_BRANDS, PLAN_NAME_KEYS, useAiAccounts, type AccountAction, type AiAccount } from "@/global/ai-accounts/use-ai-accounts";
import { planUsageDialog } from "@/global/billing/plan-usage-dialog-store";
import { openChatGptUsage } from "@/global/chatgpt/ChatGptBrand";
import { usePostOnboardingHint } from "@/global/onboarding/post-onboarding-hints";
import { usePlanReadings } from "@/features/plan-usage/use-plan-readings";
import { getCachedDateTimeFormat, getCachedNumberFormat } from "@/app/usage/format";
import { platformCapabilities } from "@/platform/capabilities";
import { useTheme } from "@/context/theme-context";
import { useLocale, useT } from "@/shared/i18n";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { feedbackDialog } from "@/shell/sidebar-sections/feedback-dialog-store";
import { preloadBillingScreen, preloadSettingsScreen } from "@/shell/topbar/nav-surface-preloads";
import { BrandIcon, ConfirmDialog, DropdownMenu, focusRingFor, Icon, Icons, MenuItem } from "../../kit";
import { useMenuEntryFocus } from "../../kit/Menu";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { useViewport } from "../../kit/viewport";
import { lookEntry } from "../../looks/registry";
import { startTryOn, useLookState } from "../../looks/store";
import { fontSize, look, radius } from "../../theme";
import { Panel } from "../topbar/chrome";
import { accountMenu, useAccountMenu } from "./account-menu-store";
import { DevicesPage, useWorkplaceLabel } from "./DevicesPage";
import { ACCOUNT_MENU_WIDTH, MenuLine, MenuAction, MenuRow, MenuText, SelectedDot, useMenuInk } from "./parts";
import { useStellaAllowance } from "./use-stella-allowance";

const ThemePicker = lazyScreen(() => import("@/settings/ThemePicker"), (module) => module.ThemePicker);

const BAR_W = 72;
const END_W = 22;
const LOW = 35;
const NEARLY_OUT = 10;
const TOP_ROOM = 72;
const HOUR = 60 * 60 * 1000;
const K = "shell.accountMenu";
const PLANS: AiPlan[] = ["claude", "chatgpt", "gemini"];
const FILL = { left: 0, top: 0, right: 0, bottom: 0 } as const;
const LONG_NAME = 26;
const PLAN_INSET = 5;
const PLAN_DROP = 2;
const REVEAL = { dur: 0.12 } as const;
/** Room inside the scrolling list for a row's focus ring (2 off the row, 2 wide), which the list's clip would otherwise cut. */
const RING_ROOM = 4;

const touchOnly = () => window.matchMedia?.("(pointer: coarse)").matches === true;

function useResetLabel() {
  const t = useT();
  const locale = useLocale();
  return (at: number) => {
    const away = at - Date.now();
    const minute = new Date(at).getMinutes() === 0 ? {} : { minute: "2-digit" as const };
    const when =
      away < 24 * HOUR
        ? getCachedDateTimeFormat(locale, `account-menu:time:${"minute" in minute}`, { hour: "numeric", ...minute }).format(at)
        : away < 7 * 24 * HOUR
          ? getCachedDateTimeFormat(locale, `account-menu:weekday:${"minute" in minute}`, { weekday: "short", hour: "numeric", ...minute }).format(at)
          : getCachedDateTimeFormat(locale, "account-menu:day", { month: "short", day: "numeric" }).format(at);
    return t(`${K}.resets`, { when });
  };
}

function LeftBar({ left, muted }: { left: number; muted?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const k = useMenuInk();
  const label = t(`${K}.left`, { percent: getCachedNumberFormat(locale, "account-menu:left", { style: "percent", maximumFractionDigits: 0 }).format(left / 100) });
  const fill = muted ? k.quiet : left < NEARLY_OUT ? k.t.c.destructive : left < LOW ? k.t.c.warning : k.t.c.primary;
  return (
    <box role="progressbar" label={label} title={label} w={BAR_W} h={4} radius={radius.full} clip={2} fill={k.track} shrink={false}>
      <box w={`${left}%`} h="full" radius={radius.full} fill={fill} />
    </box>
  );
}

const Note = ({ children }: { children: string }) => (
  <row minW={BAR_W} shrink={false}>
    <MenuText size="sm" tone="weak">{children}</MenuText>
  </row>
);

function RowActions({ account, onPick, selected }: { account: AiAccount; onPick: (action: AccountAction) => void; selected: boolean }) {
  const t = useT();
  const k = useMenuInk();
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const { actions, name } = account;
  const only = actions.length === 1 ? actions[0] : undefined;
  const pinned = focused || open || touchOnly();
  const button = (id: string, press: () => void) => (
    <row id={id} role="button" label={only ? `${only.label}, ${name}` : t("settings.engineAccounts.moreLabel", { name })} title={only?.label} expanded={only ? undefined : open} focusable focusRing={focusRingFor(k.t)} onFocus={(inside: boolean, keyboard: boolean) => setFocused(inside && keyboard)} w={END_W} h={END_W} center radius={radius.full} hoverFill={k.pill} onPress={press}>
      <Icon icon={only ? Icons.stella.X : Icons.stella.MoreHorizontal} size={14} color={k.t.c.textWeak} />
    </row>
  );
  const id = `account-menu-actions-${account.key}`;
  return (
    <box w={END_W} h={END_W} shrink={false}>
      <box absolute={FILL} center inert hoverOpacity={pinned ? undefined : [1, 0]} opacity={pinned ? 0 : undefined} motion={REVEAL}>
        <SelectedDot on={selected} />
      </box>
      <box absolute={FILL} hoverOpacity={pinned ? undefined : [0, 1]} opacity={pinned ? 1 : undefined} motion={REVEAL}>
        {only ? (
          button(id, () => onPick(only))
        ) : (
          <DropdownMenu id={id} open={open} onOpenChange={setOpen} align="end" sideOffset={4} trigger={(trigger) => button(trigger.id, trigger.toggle)}>
            {actions.map((action) => (
              <MenuItem key={action.key} destructive onSelect={() => onPick(action)}>{action.label}</MenuItem>
            ))}
          </DropdownMenu>
        )}
      </box>
    </box>
  );
}

const DotSlot = ({ on }: { on: boolean }) => (
  <box w={END_W} h={END_W} center shrink={false}>
    <SelectedDot on={on} />
  </box>
);

function AccountRow({ account, onPick }: { account: AiAccount; onPick: (action: AccountAction) => void }) {
  const t = useT();
  const resetLabel = useResetLabel();
  const reading = usePlanReadings()(account.plan, account.email);
  const signIn = account.signIn;
  // OpenAI gives apps no usage reading; its guidelines ask for this link instead.
  const manage = account.plan === "chatgpt" && !signIn && !account.checking ? t("settings.engineAccounts.manageUsage") : undefined;
  const press = () => {
    if (!signIn) return void account.use();
    accountMenu.close();
    aiSignIn.start(signIn);
  };
  return (
    <MenuRow
      id={`account-menu-${account.key}`}
      label={`${t(PLAN_NAME_KEYS[account.plan])}, ${account.name}`}
      leading={<BrandIcon brand={PLAN_BRANDS[account.plan]} size={16} />}
      selected={account.inUse}
      onPress={account.checking ? undefined : press}
      actions={manage || account.actions.length > 0 ? (
        <row shrink={false} ml={manage ? 6 : 10} gap={4} align="center">
          {manage ? <MenuAction id={`account-menu-usage-${account.key}`} label={`${manage}, ${account.name}`} onPress={() => { accountMenu.close(); openChatGptUsage(); }}>{manage}</MenuAction> : null}
          {account.actions.length > 0 ? <RowActions account={account} onPick={onPick} selected={account.inUse} /> : null}
        </row>
      ) : undefined}
      trailing={account.actions.length > 0 ? undefined : <DotSlot on={account.inUse} />}
    >
      <MenuText w={500} tone={signIn ? "weak" : "strong"} grow title={account.name.length > LONG_NAME ? account.name : undefined}>{account.name}</MenuText>
      {account.checking ? <Note>{t("selfHost.connect.checking")}</Note> : signIn ? (
        <MenuAction label={`${t("common.signIn")}, ${account.name}`} onPress={press}>{t("common.signIn")}</MenuAction>
      ) : !reading ? null : reading.left <= 0 ? (
        <Note>{resetLabel(reading.resetAt)}</Note>
      ) : (
        <LeftBar left={reading.left} />
      )}
    </MenuRow>
  );
}

function StellaRow({ inUse, use, hasOther }: { inUse: boolean; use: () => Promise<void>; hasOther: boolean }) {
  const t = useT();
  const resetLabel = useResetLabel();
  const stella = useStellaAllowance();
  if (!stella.shown) return null;
  const openPlans = () => {
    accountMenu.close();
    planUsageDialog.openPlans();
  };
  // With a plan of their own connected, running out of the free trial stops nothing, so it must not look like a warning.
  const muted = hasOther && !stella.paid;
  const out = stella.usedUp && (!muted || inUse);
  const note = out ? (stella.backAt ? resetLabel(stella.backAt) : t(`${K}.usedUp`)) : stella.onCredit ? t("billing.v3.usage.credit") : undefined;
  const planLabel = stella.signedIn ? stella.planLabel : t(`${K}.starterAi`);
  const upgrade = stella.plansOpen && stella.planLabel ? t(`${K}.${stella.topPlan ? "managePlan" : "upgrade"}`) : undefined;
  return (
    <>
      <MenuRow id="account-menu-stella" label={planLabel ? `Stella, ${planLabel}` : "Stella"} leading={<BrandIcon brand="stella" size={16} />} selected={inUse} onPress={() => void use()} actions={upgrade && planLabel ? (
        <PlanName id="account-menu-upgrade" action={upgrade} onPress={openPlans}>{planLabel}</PlanName>
      ) : null} trailing={
        <>
          {note ? <Note>{note}</Note> : stella.left === undefined ? null : <LeftBar left={stella.left} muted={muted} />}
          <DotSlot on={inUse} />
        </>
      }>
        <row minW={0} align="center">
          <MenuText w={500} tone="strong">Stella</MenuText>
          {planLabel && !upgrade ? <PlanName>{planLabel}</PlanName> : null}
        </row>
      </MenuRow>
    </>
  );
}

function PlanName({ id, children, action, onPress }: { id?: string; children: string; action?: string; onPress?: () => void }) {
  const k = useMenuInk();
  const name = <text {...look(fontSize.xs, 500, { lh: 1.35 })} color={k.t.c.textWeak} hoverColor={onPress ? k.t.c.textStrong : undefined}>{children}</text>;
  if (!onPress) return <row h={26} px={PLAN_INSET} pt={PLAN_DROP * 2} align="center" shrink={false}>{name}</row>;
  return (
    <row id={id} role="button" label={`${children}, ${action}`} title={action} focusable focusRing={focusRingFor(k.t)} hoverGroup h={26} px={PLAN_INSET} pt={PLAN_DROP * 2} align="center" radius={radius.md} onHover={(inside) => inside && preloadBillingScreen()} onPress={onPress} shrink={false}>
      {name}
    </row>
  );
}

function AddAccountRow({ plans }: { plans: AiPlan[] }) {
  const t = useT();
  const k = useMenuInk();
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu id="account-menu-add" open={open} onOpenChange={setOpen} side="left" align="start" sideOffset={10} minW={170} trigger={(trigger) => (
      <MenuRow id={trigger.id} icon={Icons.stella.Plus} name={t(`${K}.addAccount`)} onPress={trigger.toggle} trailing={<Chevron />} />
    )}>
      {plans.map((plan) => {
        const name = t(PLAN_NAME_KEYS[plan]);
        return (
          <MenuItem key={plan} id={`account-menu-add-${plan}`} label={`${t(`${K}.add`)} ${name}`} onSelect={() => { accountMenu.close(); aiSignIn.start({ plan }); }}>
            <row gap={10} align="center">
              <BrandIcon brand={PLAN_BRANDS[plan]} size={16} />
              <text {...look(fontSize.base, 500, { lh: 1.3 })} color={k.t.c.textBase}>{name}</text>
            </row>
          </MenuItem>
        );
      })}
    </DropdownMenu>
  );
}

function FooterLink({ id, children, strong, onPress }: { id: string; children: string; strong?: boolean; onPress: () => void }) {
  const k = useMenuInk();
  return (
    <row id={id} role="button" label={children} focusable focusRing={focusRingFor(k.t)} h={28} px={10} align="center" radius={radius.full} hoverFill={k.hover} onPress={onPress} shrink={false}>
      <MenuText size="sm" w={strong ? 600 : 400} tone={strong ? "strong" : "weak"}>{children}</MenuText>
    </row>
  );
}

const Chevron = () => {
  const k = useMenuInk();
  return (
    <box w={END_W} h={END_W} center shrink={false}>
      <Icon icon={Icons.stella.ChevronRight} size={15} color={k.t.c.textWeak} />
    </box>
  );
};

function Page({ children }: { children: ReactNode }) {
  const entry = useMenuEntryFocus();
  return (
    <col w="full" px={8} pt={8} pb={6} minH={0} shrink focusGroup {...entry}>
      {children}
    </col>
  );
}

function MainPage({ onPick, onTheme }: { onPick: (action: AccountAction) => void; onTheme: () => void }) {
  const t = useT();
  const k = useMenuInk();
  const { accounts, stella, geminiAvailable } = useAiAccounts();
  const { hasConnectedAccount } = useAuthSessionState();
  const sessionPaused = useAuthBootstrapState().status === "reauth_required";
  const workplace = useWorkplaceLabel();
  const connectHint = usePostOnboardingHint("connect");
  const { selectedThemeId, themes } = useTheme();
  const { worn } = useLookState();
  const themeNameKey = `settings.theme.names.${selectedThemeId}`;
  const themeName = t(themeNameKey) === themeNameKey ? (themes.find((entry) => entry.id === selectedThemeId)?.name ?? "") : t(themeNameKey);
  const leave = (then: () => void) => () => {
    accountMenu.close();
    then();
  };
  const plans = PLANS.filter((plan) => plan !== "gemini" || geminiAvailable).filter((plan) => plan !== "claude" || platformCapabilities.nativeBridges || hasConnectedAccount);
  return (
    <Page>
      <col minH={0} shrink scrollY pad={RING_ROOM} mx={-RING_ROOM} my={-RING_ROOM} role="group" label={t("settings.tabs.ai")}>
        <StellaRow inUse={stella.inUse} use={stella.use} hasOther={accounts.length > 0} />
        {accounts.map((account) => <AccountRow key={account.key} account={account} onPick={onPick} />)}
      </col>
      <MenuLine />
      {plans.length > 0 ? <AddAccountRow plans={plans} /> : null}
      {workplace !== undefined || platformCapabilities.phoneAccess ? (
        <MenuRow id="account-menu-devices" icon={Icons.stella.Monitor} name={t(`${K}.devices`)} onPress={() => accountMenu.show("devices")} trailing={
          <>
            {connectHint.active ? <box w={6} h={6} radius={radius.full} fill={k.t.c.destructive} shrink={false} /> : null}
            {workplace ? <MenuText tone="weak">{workplace}</MenuText> : null}
            <Chevron />
          </>
        } />
      ) : null}
      <MenuRow id="settings-menu-settings" icon={Icons.stella.Settings} name={t("settings.title")} onPress={leave(() => settingsDialog.open())} trailing={<Chevron />} />
      <MenuRow id="settings-menu-theme" icon={Icons.stella.Palette} name={t(`${K}.theme`)} onPress={leave(onTheme)} trailing={<><MenuText tone="weak">{themeName}</MenuText><Chevron /></>} />
      {platformCapabilities.localFiles ? <MenuRow id="settings-menu-looks" icon={Icons.stella.Wand2} name={t("app.looks.title")} onPress={leave(() => void startTryOn())} trailing={<><MenuText tone="weak">{t(lookEntry(worn)?.nameKey ?? "app.looks.names.original")}</MenuText><Chevron /></>} /> : null}
      <row w="full" pt={4} align="center" shrink={false}>
        <FooterLink id="settings-menu-feedback" onPress={leave(() => feedbackDialog.open())}>{t("sidebar.feedback")}</FooterLink>
        <box grow={1} />
        {!hasConnectedAccount || sessionPaused ? <FooterLink id="settings-menu-sign-in" strong onPress={leave(() => openSignInDialogFrom("top_bar"))}>{t("common.signIn")}</FooterLink> : null}
        {hasConnectedAccount ? <FooterLink id="settings-menu-sign-out" onPress={leave(() => openSignOutDialog())}>{t("common.signOut")}</FooterLink> : null}
      </row>
    </Page>
  );
}

/** The account menu: Stella, the person's AI accounts, devices and settings. `anchor` is the button that opens it. */
export function AccountMenu({ anchor }: { anchor: string }) {
  const { open, page } = useAccountMenu();
  const [themeOpen, setThemeOpen] = useState(false);
  const themeReady = useLazyReady(themeOpen, ThemePicker);
  const [pending, setPending] = useState<{ action: AccountAction; open: boolean } | null>(null);
  const maxH = useViewport((_, h) => h - TOP_ROOM, open);
  const warmed = useRef(false);
  useEffect(() => {
    if (!open || warmed.current) return;
    warmed.current = true;
    preloadSettingsScreen();
    void ThemePicker.preload();
  }, [open]);
  const t = useT();
  return (
    <>
      <Panel id="account-menu" anchor={anchor} open={open} onClose={accountMenu.close} w={ACCOUNT_MENU_WIDTH} maxH={maxH} label={t("sidebar.account")}>
        {page === "devices" ? (
          <Page key="devices">
            <DevicesPage onBack={() => accountMenu.show("main")} onClose={accountMenu.close} />
          </Page>
        ) : (
          <MainPage key="main" onTheme={() => setThemeOpen(true)} onPick={(action) => { accountMenu.close(); setPending({ action, open: true }); }} />
        )}
      </Panel>
      {pending ? (
        <ConfirmDialog id="account-menu-confirm" open={pending.open} onOpenChange={(next) => setPending((current) => current && { ...current, open: next })} title={pending.action.confirm.title} body={pending.action.confirm.body} confirmLabel={pending.action.confirm.confirmLabel} onConfirm={pending.action.run} />
      ) : null}
      {themeOpen && themeReady ? <ThemePicker hideTrigger open={themeOpen} onOpenChange={setThemeOpen} side="bottom" align="end" anchor={anchor} /> : null}
    </>
  );
}