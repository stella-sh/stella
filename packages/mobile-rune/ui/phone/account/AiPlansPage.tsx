import { useState, type ReactNode } from "react";
import { isEngineConnectionUsable, type EngineProvider } from "@stella/contracts/backend/engines";
import { getCachedDateTimeFormat, getCachedNumberFormat } from "@/app/usage/format";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useLocale, useT } from "@/shared/i18n";
import { useStellaAllowance } from "@/shell/account-menu/use-stella-allowance";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { alpha } from "../../../../desktop-rune/ui/theme";
import { isUsStorefront, useStorefront } from "../../../js/replace/ui/global/billing/store-checkout";
import { phoneMenu, usePhoneMenuSource } from "../ask";
import { glyph } from "../icons";
import { Dot, PRESS, RowAction, Spinner, tapLight, TEXT, TNUM, useRn } from "../kit";
import { ConnectStep, openChatGptUsage } from "./engine-connect";
import { PLAN_NAME_KEYS, useAiAccounts, type AiAccount, type AiAccounts, type AiPlan } from "./use-ai-accounts";
import { usePlanReadings } from "./use-plan-readings";

// The Account drawer's "AI plans" page: Stella and every Claude, ChatGPT and Gemini account in one list. A row is a
// name, and what's left of the plan under it as a bar in the text's own colour; a tap moves Stella onto it, and the
// plan in use has the dot.

const K = "shell.accountMenu";
const HOUR = 60 * 60 * 1000;
const BAR_H = 4;

function PlanRow({ id, label, name, detail, weak, selected, usage, trailing, onPress }: { id: string; label: string; name: string; detail?: string; weak?: boolean; selected: boolean; usage?: ReactNode; trailing?: ReactNode; onPress?: () => void }) {
  const c = useRn();
  return (
    <col id={id} role="radio" label={label} selected={selected} checked={selected} focusable={Boolean(onPress)} minH={50} py={usage ? 10 : 0} justify="center" {...PRESS} onPress={onPress}>
      <row align="center" gap={10} minH={28}>
        <row grow={1} minW={0} align="center" gap={8}>
          <row align="center" gap={8} shrink minW={0}>
            <text {...TEXT.navLabel} color={weak ? c.textMuted : c.text} nowrap truncate={detail ? undefined : "middle"} shrink={!detail} minW={0}>
              {name}
            </text>
            {detail ? (
              <text {...TEXT.identitySecondary} color={c.textMuted} mt={3} nowrap truncate="middle" shrink minW={0}>
                {detail}
              </text>
            ) : null}
          </row>
          {/* Held on every row, so a long name is cut the same before and after it's picked. */}
          <box shrink={false} opacity={selected ? 1 : 0}>
            <Dot size={6} />
          </box>
        </row>
        {trailing ? (
          // Its finger room adds no height.
          <row my={-8} align="center" shrink={false}>
            {trailing}
          </row>
        ) : null}
      </row>
      {usage}
    </col>
  );
}

/** "5 PM" today, "Mon, 5 PM" this week, "Jan 17" after that. */
function useWhen() {
  const locale = useLocale();
  return (at: number) => {
    const away = at - Date.now();
    const minute = new Date(at).getMinutes() === 0 ? {} : { minute: "2-digit" as const };
    const [key, options]: [string, Intl.DateTimeFormatOptions] =
      away < 24 * HOUR ? ["time", { hour: "numeric", ...minute }] : away < 7 * 24 * HOUR ? ["weekday", { weekday: "short", hour: "numeric", ...minute }] : ["day", { month: "short", day: "numeric" }];
    return getCachedDateTimeFormat(locale, `phone-account:${key}:${"minute" in minute}`, options).format(at);
  };
}

function UsageNote({ children }: { children?: string }) {
  const c = useRn();
  return (
    <text {...TEXT.identitySecondary} color={c.textMuted} features={TNUM} maxLines={1}>
      {children ?? " "}
    </text>
  );
}

/** The plan's bar and the line under it: what's left and when it starts over, or when a used-up plan is back. */
function Usage({ left, resetsAt, out }: { left?: number; resetsAt?: number; out?: string }) {
  const c = useRn();
  const t = useT();
  const locale = useLocale();
  const when = useWhen();
  const percent = left === undefined ? undefined : t(`${K}.left`, { percent: getCachedNumberFormat(locale, "phone-account:left", { style: "percent", maximumFractionDigits: 0 }).format(left / 100) });
  const line = out ?? (percent && resetsAt ? `${percent} · ${t("billing.v3.usage.resets", { date: when(resetsAt) })}` : percent);
  return (
    <col mt={6} gap={7}>
      <row role="progressbar" label={percent} h={BAR_H} radius={BAR_H / 2} fill={alpha(c.text, c.dark ? 0.14 : 0.09)}>
        {left && !out ? <box w={`${left}%`} minW={BAR_H} h="full" radius={BAR_H / 2} fill={c.text} /> : null}
      </row>
      <UsageNote>{line}</UsageNote>
    </col>
  );
}

function ManageUsage() {
  const c = useRn();
  const t = useT();
  const label = t("mobile.engineAccounts.manageUsage");
  return (
    <row id="phone-ai-plans-chatgpt-usage" role="button" label={label} focusable selfAlign="start" h={34} mt={-6} mb={-8} pr={16} gap={4} align="center" pressScale={0.97} onPress={openChatGptUsage}>
      <text {...TEXT.identitySecondary} color={c.textMuted}>
        {label}
      </text>
      <Icon icon={glyph("arrow-up-right")} size={12} color={c.textMuted} />
    </row>
  );
}

/** A quiet ⋯ that opens its native menu out of itself. */
function MoreButton({ id, label, items, disabled, working }: { id: string; label: string; items: AiAccount["menu"]; disabled?: boolean; working?: boolean }) {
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

function AccountRow({ account, readings, ai, scope, named }: { account: AiAccount; readings: ReturnType<typeof usePlanReadings>; ai: AiAccounts; scope: string; named: boolean }) {
  const t = useT();
  const when = useWhen();
  const { plan, name, email, signIn, note, menu } = account;
  const reading = plan === "chatgpt" || signIn || note ? undefined : readings(plan, email);
  const id = `${scope}-${safeId(account.key)}`;
  const provider = t(PLAN_NAME_KEYS[plan]);
  const split = named && name !== provider;
  return (
    <PlanRow
      id={id}
      label={name === provider ? name : `${provider}, ${name}`}
      name={split ? provider : name}
      detail={split ? name : undefined}
      weak={Boolean(signIn)}
      selected={account.inUse}
      usage={
        reading ? (
          <Usage left={reading.left} resetsAt={reading.resetAt} out={reading.left <= 0 ? t(`${K}.back`, { when: when(reading.resetAt) }) : undefined} />
        ) : note ? (
          <UsageNote>{note}</UsageNote>
        ) : account.manageUsage ? (
          <ManageUsage />
        ) : undefined
      }
      onPress={ai.busy ? undefined : (signIn ?? account.use)}
      trailing={
        signIn || menu.length > 0 ? (
          <>
            {signIn ? <RowAction id={`${id}-sign-in`} label={t("settings.engineAccounts.signIn")} disabled={ai.busy} onPress={signIn} /> : null}
            {menu.length > 0 ? <MoreButton id={`${id}-more`} label={t("settings.engineAccounts.moreLabel", { name })} items={menu} disabled={ai.busy} working={ai.pending === account.key && !account.inUse} /> : null}
          </>
        ) : null
      }
    />
  );
}

function StellaRow({ ai, onPlans }: { ai: AiAccounts; onPlans: () => void }) {
  const t = useT();
  const when = useWhen();
  const stella = useStellaAllowance();
  const monthly = useBackendValue("billing.status", stella.signedIn ? {} : "skip")?.usage?.monthlyResetsAt;
  const us = isUsStorefront(useStorefront());
  if (!stella.shown) return null;
  const out = stella.usedUp ? (stella.backAt ? t(`${K}.back`, { when: when(stella.backAt) }) : t(`${K}.usedUp`)) : stella.onCredit ? t("billing.v3.usage.credit") : undefined;
  const name = stella.planLabel ? `Stella ${stella.planLabel}` : "Stella";
  const known = stella.planLabel !== undefined;
  return (
    <PlanRow
      id="phone-ai-plans-stella"
      label={name}
      name={name}
      selected={ai.stella.inUse}
      // The bar is held while the plan loads, so the rows under it stay put.
      usage={stella.plansOpen && (!known || out || stella.left !== undefined) ? <Usage left={stella.left} resetsAt={stella.paid && monthly ? monthly : undefined} out={out} /> : undefined}
      onPress={ai.busy ? undefined : ai.stella.use}
      trailing={stella.plansOpen && known ? <RowAction id="phone-ai-plans-manage" label={t(`${K}.${stella.topPlan || !us ? "managePlan" : "upgrade"}`)} onPress={onPlans} /> : null}
    />
  );
}

function AddRow({ ai, plans, scope }: { ai: AiAccounts; plans: AiPlan[]; scope: string }) {
  const c = useRn();
  const t = useT();
  return (
    <row minH={50} gap={18} align="center" wrap>
      <text {...TEXT.textAction} color={c.textMuted} maxLines={1}>
        {t(`${K}.add`)}
      </text>
      {plans.map((plan) => {
        const add = ai.add[plan];
        const id = `${scope}-add-${plan}`;
        const name = t(PLAN_NAME_KEYS[plan]);
        return add ? <RowAction key={plan} id={id} label={name} accessibilityLabel={`${t(`${K}.add`)} ${name}`} disabled={ai.busy} onPress={() => { tapLight(); add(id); }} /> : null;
      })}
    </row>
  );
}

/** Rows to hold open while the accounts load the first time, as many as there were last time. */
const COUNT_KEY = "stella-phone.ai-accounts-listed";
const listedLastTime = (): number => Math.min(6, Math.max(0, Number(localStorage.getItem(COUNT_KEY)) || 0));
const rememberListed = (count: number) => {
  if (listedLastTime() !== count) localStorage.setItem(COUNT_KEY, String(count));
};

/** Stella, every AI account, then "Add". A sign-in under way takes the list's place. */
export function AiPlansPage({ onPlans }: { onPlans: () => void }) {
  const t = useT();
  const ai = useAiAccounts();
  const readings = usePlanReadings(ai.engines);
  const [reserved] = useState(listedLastTime);
  if (ai.loaded) rememberListed(ai.accounts.length);
  if (ai.connecting) return <ConnectStep plan={ai.connecting} connect={ai.connect} placeName={ai.connectPlace} />;
  return (
    <col w="full" role="radiogroup" label={t("settings.tabs.ai")}>
      <StellaRow ai={ai} onPlans={onPlans} />
      {ai.loaded ? ai.accounts.map((account) => <AccountRow key={account.key} account={account} readings={readings} ai={ai} scope="phone-ai-plans" named />) : reserved > 0 ? <box h={reserved * 50} /> : null}
      <AddRow ai={ai} plans={["claude", "chatgpt", "gemini"]} scope="phone-ai-plans" />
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
    <col w="full" role="radiogroup">
      {ai.accounts.filter((account) => account.plan === plan).map((account) => <AccountRow key={account.key} account={account} readings={readings} ai={ai} scope="phone-chat-settings" named={false} />)}
      <AddRow ai={ai} plans={[plan]} scope="phone-chat-settings" />
    </col>
  );
}

/** The Account drawer row's value: the plans connected now ("Claude, Gemini"), or "Not connected". */
export function useAiPlansSummary(enabled: boolean): string | undefined {
  const t = useT();
  const settings = useCloudEngines(enabled);
  const devices = useBackendValue("devices.list", enabled ? {} : "skip")?.devices;
  if (!enabled || settings === undefined) return undefined;
  const names = [
    // Claude counts wherever it's signed in (the cloud or a computer); the helper only knows the cloud.
    settings.connections.some((row) => row.provider === "anthropic" && (row.places ?? []).length > 0) ? "Claude" : null,
    settings.connections.some((row) => row.provider === "chatgpt" && isEngineConnectionUsable(row)) ? "ChatGPT" : null,
    devices?.some((device) => device.availability?.capabilities.includes("antigravity")) ? "Gemini" : null,
  ].filter(Boolean);
  return names.length > 0 ? names.join(", ") : t("settings.engineAccounts.notConnected");
}
