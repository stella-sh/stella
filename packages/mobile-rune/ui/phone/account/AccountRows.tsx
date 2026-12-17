import { useState, type ReactNode } from "react";
import type { EngineProvider } from "@stella/contracts/backend/engines";
import { getCachedDateTimeFormat, getCachedNumberFormat } from "@/app/usage/format";
import { useLocale, useT } from "@/shared/i18n";
import { useStellaAllowance } from "@/shell/account-menu/use-stella-allowance";
import { Icon, type IconData } from "../../../../desktop-rune/ui/kit";
import { alpha, fontSize, radius } from "../../../../desktop-rune/ui/theme";
import { isUsStorefront, useStorefront } from "../../../js/replace/ui/global/billing/store-checkout";
import { phoneMenu, usePhoneMenuSource } from "../ask";
import { ProviderMark } from "../chat-settings/ProviderMark";
import { glyph } from "../icons";
import { Dot, PRESS, RowAction, rt, Spinner, tapLight, TEXT, TNUM, useRn } from "../kit";
import { ConnectStep, openChatGptUsage } from "./engine-connect";
import { PLAN_NAME_KEYS, useAiAccounts, type AiAccount, type AiAccounts, type AiPlan } from "./use-ai-accounts";
import { usePlanReadings } from "./use-plan-readings";

// The rows of the Account drawer, as the desktop's account menu draws them, at a finger's size: a mark, a name, and
// what's left of the plan under it. A selected row only changes its fill and dot, so switching moves nothing.

const K = "shell.accountMenu";
/** A row's fill reaches this far past its text, into the drawer's gutter. */
const BLEED = 12;
const LEAD = 24;
export const ROW_GAP = 12;
const LOW = 35;
const NEARLY_OUT = 10;
const HOUR = 60 * 60 * 1000;
const USAGE_H = 18;
const USAGE_TEXT = rt(fontSize.base, 500, 0, USAGE_H);

const MARKS: Record<AiPlan, string> = { claude: "anthropic", chatgpt: "chatgpt", gemini: "gemini" };

export function MenuRow({ id, icon, leading, label, name, weak, meta, selected, attention, below, trailing, chevron, onPress }: { id: string; icon?: IconData; leading?: ReactNode; label?: string; name: string; weak?: boolean; meta?: string; selected?: boolean; attention?: boolean; below?: ReactNode; trailing?: ReactNode; chevron?: boolean; onPress?: () => void }) {
  const c = useRn();
  return (
    <row
      id={id}
      role={selected === undefined ? "button" : "radio"}
      label={label ?? (meta ? `${name}, ${meta}` : name)}
      selected={selected}
      checked={selected}
      focusable={Boolean(onPress)}
      mx={-BLEED}
      px={BLEED}
      minH={50}
      py={below ? 10 : 4}
      gap={ROW_GAP}
      align="center"
      radius={radius["2xl"]}
      fill={selected ? alpha(c.text, c.dark ? 0.1 : 0.06) : undefined}
      {...PRESS}
      onPress={onPress}
    >
      <box w={LEAD} h={LEAD} center shrink={false} selfAlign={below ? "start" : undefined}>
        {leading ?? (icon ? <Icon icon={icon} size={20} color={c.textMuted} /> : null)}
      </box>
      <col grow={1} minW={0}>
        <row align="center" gap={8} minH={LEAD}>
          <text {...TEXT.identityPrimary} color={weak ? c.textMuted : c.text} nowrap truncate="middle" shrink minW={0}>
            {name}
          </text>
          {/* Held on every row that can be picked, so a long name is cut the same before and after. */}
          {selected !== undefined || attention ? (
            <box shrink={false} opacity={selected || attention ? 1 : 0}>
              <Dot size={7} />
            </box>
          ) : null}
          {below && trailing ? (
            <>
              <box grow={1} />
              {/* Beside the name, so every bar runs the row's full width; its finger room adds no height. */}
              <row my={-8} align="center" shrink={false}>
                {trailing}
              </row>
            </>
          ) : null}
        </row>
        {below}
      </col>
      {meta ? (
        <text {...TEXT.listTrailing} color={c.textMuted} maxLines={1} shrink maxW="50%">
          {meta}
        </text>
      ) : null}
      {below ? null : trailing}
      {chevron ? <Icon icon={glyph("chevron-right")} size={15} color={c.textWeaker} /> : null}
    </row>
  );
}

function useBackLabel() {
  const t = useT();
  const locale = useLocale();
  return (at: number) => {
    const away = at - Date.now();
    const minute = new Date(at).getMinutes() === 0 ? {} : { minute: "2-digit" as const };
    const [key, options]: [string, Intl.DateTimeFormatOptions] =
      away < 24 * HOUR ? ["time", { hour: "numeric", ...minute }] : away < 7 * 24 * HOUR ? ["weekday", { weekday: "short", hour: "numeric", ...minute }] : ["day", { month: "short", day: "numeric" }];
    return t(`${K}.back`, { when: getCachedDateTimeFormat(locale, `phone-account:${key}:${"minute" in minute}`, options).format(at) });
  };
}

/** The line under a name: what's left as a bar and its percent, or a few words in its place. */
function Usage({ left, muted, note }: { left?: number; muted?: boolean; note?: string }) {
  const c = useRn();
  const t = useT();
  const locale = useLocale();
  if (note) {
    return (
      <text {...USAGE_TEXT} color={c.textMuted} mt={3} maxLines={1}>
        {note}
      </text>
    );
  }
  if (left === undefined) return <box h={USAGE_H} mt={3} />;
  const label = t(`${K}.left`, { percent: getCachedNumberFormat(locale, "phone-account:left", { style: "percent", maximumFractionDigits: 0 }).format(left / 100) });
  const fill = muted ? alpha(c.text, c.dark ? 0.34 : 0.28) : left < NEARLY_OUT ? c.danger : left < LOW ? c.warning : c.accent;
  return (
    <row mt={3} h={USAGE_H} gap={10} align="center">
      <row role="progressbar" label={label} grow={1} minW={0} h={4} radius={2} fill={alpha(c.text, c.dark ? 0.14 : 0.09)}>
        <box w={`${left}%`} minW={4} h="full" radius={2} fill={fill} />
      </row>
      <text {...USAGE_TEXT} color={c.textMuted} features={TNUM} minW={62} textAlign="end" maxLines={1} shrink={false}>
        {label}
      </text>
    </row>
  );
}

function ManageUsage() {
  const c = useRn();
  const t = useT();
  const label = t("mobile.engineAccounts.manageUsage");
  return (
    <row id="phone-account-chatgpt-usage" role="button" label={label} focusable selfAlign="start" h={USAGE_H + 14} mt={-4} mb={-7} pr={16} gap={4} align="center" pressScale={0.97} onPress={openChatGptUsage}>
      <text {...USAGE_TEXT} color={c.textMuted}>
        {label}
      </text>
      <Icon icon={glyph("arrow-up-right")} size={12} color={c.textMuted} />
    </row>
  );
}

/** A quiet ⋯ that opens its native menu out of itself. */
export function MoreButton({ id, label, items, disabled, working }: { id: string; label: string; items: AiAccount["menu"]; disabled?: boolean; working?: boolean }) {
  const c = useRn();
  const t = useT();
  const out = usePhoneMenuSource(id);
  if (working) {
    return (
      <box w={36} h={36} mr={-8} center shrink={false}>
        <Spinner color={c.textMuted} size={18} />
      </box>
    );
  }
  const open = () => {
    tapLight();
    void phoneMenu(id, items, t("mobile.common.cancel")).then((picked) => items.find((item) => item.id === picked)?.run());
  };
  return (
    <box id={id} role="button" label={label} focusable={!disabled} hidden={out} w={36} h={36} mr={-8} center shrink={false} {...PRESS} onPress={disabled ? () => undefined : open}>
      <Icon icon={glyph("ellipsis")} size={18} color={c.textMuted} />
    </box>
  );
}

const safeId = (value: string) => value.replace(/[^A-Za-z0-9_-]/gu, "_");

function AccountRow({ account, readings, ai, scope }: { account: AiAccount; readings: ReturnType<typeof usePlanReadings>; ai: AiAccounts; scope: string }) {
  const t = useT();
  const backLabel = useBackLabel();
  const { plan, name, email, signIn, note, menu } = account;
  const reading = plan === "chatgpt" || signIn || note ? undefined : readings(plan, email);
  const id = `${scope}-${safeId(account.key)}`;
  const below = reading ? (
    <Usage left={reading.left} note={reading.left <= 0 ? backLabel(reading.resetAt) : undefined} />
  ) : note ? (
    <Usage note={note} />
  ) : account.manageUsage ? (
    <ManageUsage />
  ) : undefined;
  return (
    <MenuRow
      id={id}
      label={plan === "gemini" ? name : `${t(PLAN_NAME_KEYS[plan])}, ${name}`}
      leading={<ProviderMark provider={MARKS[plan]} size={22} />}
      name={name}
      weak={Boolean(signIn)}
      selected={account.inUse}
      below={below}
      onPress={ai.busy ? undefined : (signIn ?? account.use)}
      trailing={
        <>
          {signIn ? <RowAction id={`${id}-sign-in`} label={t("settings.engineAccounts.signIn")} disabled={ai.busy} onPress={signIn} /> : null}
          {menu.length > 0 ? <MoreButton id={`${id}-more`} label={t("settings.engineAccounts.moreLabel", { name })} items={menu} disabled={ai.busy} working={ai.pending === account.key && !account.inUse} /> : null}
        </>
      }
    />
  );
}

function StellaRow({ ai, onPlans }: { ai: AiAccounts; onPlans: () => void }) {
  const t = useT();
  const backLabel = useBackLabel();
  const stella = useStellaAllowance();
  const us = isUsStorefront(useStorefront());
  if (!stella.shown) return null;
  // With a plan of their own connected, running out of the free trial stops nothing, so it must not look like a warning.
  const muted = ai.accounts.length > 0 && !stella.paid;
  const out = stella.usedUp && (!muted || ai.stella.inUse);
  const note = out ? (stella.backAt ? backLabel(stella.backAt) : t(`${K}.usedUp`)) : stella.onCredit ? t("billing.v3.usage.credit") : undefined;
  const name = stella.planLabel ? `Stella ${stella.planLabel}` : "Stella";
  const known = stella.planLabel !== undefined;
  return (
    <MenuRow
      id="phone-account-stella"
      leading={<ProviderMark provider="stella" size={22} />}
      name={name}
      selected={ai.stella.inUse}
      // The line is held while the plan loads, so the rows under it stay put.
      below={stella.plansOpen && (!known || note || stella.left !== undefined) ? <Usage left={stella.left} muted={muted} note={note} /> : undefined}
      onPress={ai.busy ? undefined : ai.stella.use}
      trailing={stella.plansOpen && known ? <RowAction id="phone-account-plans" label={t(`${K}.${stella.topPlan || !us ? "managePlan" : "upgrade"}`)} onPress={onPlans} /> : null}
    />
  );
}

function AddRow({ ai, plans, scope }: { ai: AiAccounts; plans: AiPlan[]; scope: string }) {
  const c = useRn();
  const t = useT();
  return (
    <row minH={50} gap={ROW_GAP} align="center">
      <box w={LEAD} h={LEAD} center shrink={false}>
        <Icon icon={glyph("plus")} size={19} color={c.textMuted} />
      </box>
      <row grow={1} minW={0} gap={20} align="center">
        {plans.map((plan) => {
          const add = ai.add[plan];
          const id = `${scope}-add-${plan}`;
          const name = t(PLAN_NAME_KEYS[plan]);
          return add ? <RowAction key={plan} id={id} label={name} accessibilityLabel={`${t(`${K}.add`)} ${name}`} disabled={ai.busy} onPress={() => { tapLight(); add(id); }} /> : null;
        })}
      </row>
    </row>
  );
}

/** Rows to hold open while the accounts load the first time, as many as there were last time. */
const COUNT_KEY = "stella-phone.ai-accounts-listed";
const listedLastTime = (): number => Math.min(6, Math.max(0, Number(localStorage.getItem(COUNT_KEY)) || 0));
const rememberListed = (count: number) => {
  if (listedLastTime() !== count) localStorage.setItem(COUNT_KEY, String(count));
};

/** Stella, then "Add", then every AI account, the one Stella runs on marked. */
export function AiAccountRows({ ai, onPlans }: { ai: AiAccounts; onPlans: () => void }) {
  const t = useT();
  const readings = usePlanReadings(ai.engines);
  const [reserved] = useState(listedLastTime);
  if (ai.loaded) rememberListed(ai.accounts.length);
  return (
    <col w="full" gap={2} role="radiogroup" label={t("settings.tabs.ai")}>
      <StellaRow ai={ai} onPlans={onPlans} />
      <AddRow ai={ai} plans={["claude", "chatgpt", "gemini"]} scope="phone-account" />
      {ai.loaded ? ai.accounts.map((account) => <AccountRow key={account.key} account={account} readings={readings} ai={ai} scope="phone-account" />) : reserved > 0 ? <box h={reserved * 52 - 2} /> : null}
    </col>
  );
}

/** One provider's accounts in Chat settings. */
export function ProviderAccounts({ provider }: { provider: EngineProvider }) {
  const ai = useAiAccounts();
  const readings = usePlanReadings(ai.engines);
  const plan = provider === "anthropic" ? "claude" : "chatgpt";
  if (ai.connecting === plan) return <ConnectStep plan={plan} connect={ai.connect} placeName={ai.connectPlace} />;
  return (
    <col w="full" gap={2} role="radiogroup">
      {ai.accounts.filter((account) => account.plan === plan).map((account) => <AccountRow key={account.key} account={account} readings={readings} ai={ai} scope="phone-chat-settings" />)}
      <AddRow ai={ai} plans={[plan]} scope="phone-chat-settings" />
    </col>
  );
}