import { createContext, useContext, useState, type ReactNode } from "react";
import type { SavedValuesListedDevice } from "@stella/contracts/saved-values";
import { deliverPhoneCard, usePhoneDeliveries } from "@/features/user-ask/phone-delivery";
import { showToast } from "@/kit";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../../../../desktop-rune/ui/kit";
import { useTokens, radius } from "../../../../desktop-rune/ui/theme";
import { floatingCard } from "../../../../desktop-rune/ui/chat/surfaces";
import { isStaleRecipients, removeSavedValuesDevice } from "../../saved-values/saved-values";
import {
  allowSavedValuesJoin,
  answerSavedValuesJoin,
  askSavedValuesAgain,
  confirmSavedValuesCode,
  declineSavedValuesJoin,
  isAccountChanged,
  startSavedValuesOver,
  useSavedValuesTrust,
  type SavedValuesRequestView,
  type SavedValuesTrustView,
} from "../../saved-values/trust";
import { phoneAlert, phoneSheet } from "../ask";
import { Button, rt, TEXT, useRn } from "../kit";
import { tapLight } from "../kit";

// packages/mobile's SavedLoginsSection (the drawer's Saved logins page) and SavedLoginsCards: the
// devices that hold this account's saved logins, a device asking to join (a code to compare on
// both screens), this phone waiting to be let in, or a device list that doesn't add up.

type Waiting = Extract<SavedValuesTrustView, { standing: "waiting" }>;
type Run = (action: () => Promise<void>) => void;

const LOOK = {
  title: rt(15, 600, -0.2, 21),
  body: rt(14, 400, 0, 19.5),
  codeLine: rt(15, 400, 0, 30),
  action: rt(14, 600),
  secondary: rt(14, 500),
  link: rt(14, 500, 0, 19),
} as const;

const errorText = (e: unknown): string => (e instanceof Error && e.message ? e.message : String(e));

function useSavedLoginsAction() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const run: Run = (action) => {
    if (busy) return;
    tapLight();
    setBusy(true);
    void action()
      .catch((error: unknown) => isAccountChanged(error) ? undefined : void phoneAlert(t("mobile.savedLogins.section"), isStaleRecipients(error) ? t("settings.secureValues.errors.devices") : errorText(error), t("common.gotIt")))
      .finally(() => setBusy(false));
  };
  return { busy, run };
}

export function SavedLoginsPage() {
  const t = useT();
  const trust = useSavedValuesTrust();
  const { busy, run } = useSavedLoginsAction();
  if (trust.standing === "off") return null;

  const confirmRemove = async (device: SavedValuesListedDevice) => {
    tapLight();
    const choice = await phoneSheet({
      title: t("mobile.savedLogins.removeTitle", { name: device.name }),
      message: t("mobile.savedLogins.removeBody"),
      actions: [{ id: "remove", label: t("mobile.savedLogins.remove") }],
      destructive: "remove",
      cancel: t("mobile.common.cancel"),
      alert: true,
    });
    if (choice === "remove") run(() => removeSavedValuesDevice(device.deviceId));
  };

  return (
    <col>
      {trust.standing === "waiting" ? <WaitingCard waiting={trust} /> : null}
      {trust.standing === "problem" ? <ProblemCard /> : null}
      {trust.standing === "member" ? (
        <>
          <col gap={12}>
            {trust.requests.map((request) => (
              <RequestCard key={request.joinId} request={request} />
            ))}
          </col>
          <col gap={4} mt={trust.requests.length > 0 ? 18 : 0}>
            {trust.devices.map((device) => (
              <DeviceRow
                key={device.deviceId}
                device={device}
                sameName={trust.devices.some((other) => other !== device && other.name === device.name)}
                busy={busy}
                onRemove={() => void confirmRemove(device)}
              />
            ))}
          </col>
        </>
      ) : null}
    </col>
  );
}

function DeviceRow({ device, sameName, busy, onRemove }: { device: SavedValuesListedDevice; sameName: boolean; busy: boolean; onRemove: () => void }) {
  const t = useT();
  const c = useRn();
  const detail = [
    device.thisDevice ? t("mobile.savedLogins.thisPhone") : device.quiet ? t("mobile.savedLogins.quiet") : null,
    sameName
      ? t("settings.secureValues.added", {
          added: new Date(device.addedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
        })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <row id={`phone-saved-logins-device-${device.deviceId}`} minH={50} py={7} align="center" gap={12}>
      <box w={24} center shrink={false}>
        <Icon icon={device.kind === "phone" ? Icons.stella.Smartphone : Icons.stella.Monitor} size={20} color={c.textMuted} />
      </box>
      <col grow={1} minW={0} gap={3}>
        <text {...TEXT.toggleLabel} color={c.text} maxLines={1}>
          {device.name}
        </text>
        {detail ? (
          <text {...TEXT.rowSub} color={c.textMuted}>
            {detail}
          </text>
        ) : null}
      </col>
      {device.thisDevice ? null : (
        <Button size="sm" label={t("mobile.savedLogins.remove")} accessibilityLabel={t("mobile.savedLogins.removeTitle", { name: device.name })} disabled={busy} onPress={onRemove} />
      )}
    </row>
  );
}

export function RequestCard({ request }: { request: SavedValuesRequestView }) {
  const t = useT();
  const key = `join:${request.joinId}`;
  const pending = usePhoneDeliveries();
  const inChat = useContext(SavedLoginsInChat);
  const { busy, run: runInSettings } = useSavedLoginsAction();
  if (pending.has(key)) return null;
  const run: Run = !inChat ? runInSettings : (action) => {
    tapLight();
    void deliverPhoneCard(key, async (current) => {
      try {
        await action();
      } catch {
        if (current()) showToast({ title: t("userAsk.errors.answer"), variant: "error" });
      }
    }, undefined);
  };
  return (
    <Card
      title={request.code ? <CodeLine name={request.name} code={request.code} /> : t("mobile.savedLogins.allowTitle", { name: request.name })}
      line={request.answered && !request.code ? t("mobile.savedLogins.confirmed", { name: request.name }) : undefined}
    >
      <Action label={t("mobile.savedLogins.notNow")} disabled={busy} onPress={() => run(() => declineSavedValuesJoin(request.joinId))} />
      {request.code ? (
        <Action primary label={t("mobile.savedLogins.matches")} disabled={busy} onPress={() => run(() => allowSavedValuesJoin(request.joinId))} />
      ) : request.answered ? null : (
        <Action primary label={t("mobile.savedLogins.allow")} disabled={busy} onPress={() => run(() => answerSavedValuesJoin(request.joinId))} />
      )}
    </Card>
  );
}

export function WaitingCard({ waiting }: { waiting: Waiting }) {
  const t = useT();
  const { busy, run } = useSavedLoginsAction();
  const name = waiting.answeredBy ?? "";

  if (waiting.stopped) {
    return (
      <Card title={t(`mobile.savedLogins.${waiting.stopped}`)}>
        <Action primary label={t("mobile.savedLogins.askAgain")} disabled={busy} onPress={() => run(askSavedValuesAgain)} />
      </Card>
    );
  }
  if (!waiting.code) {
    return (
      <Card title={t("mobile.savedLogins.waitingTitle")} line={t("mobile.savedLogins.waitingBody", { names: waiting.names.join(" / ") })}>
        <StartOver disabled={busy} run={run} />
        <Action label={t("mobile.savedLogins.askAgain")} disabled={busy} onPress={() => run(askSavedValuesAgain)} />
      </Card>
    );
  }
  if (waiting.confirmed) {
    return (
      <Card title={t("mobile.savedLogins.confirmed", { name })} line={<CodeLine name={name} code={waiting.code} />}>
        <UseAnother disabled={busy} run={run} />
      </Card>
    );
  }
  return (
    <Card title={t("mobile.savedLogins.waitingTitle")} line={<CodeLine name={name} code={waiting.code} />}>
      <UseAnother disabled={busy} run={run} />
      <Action primary label={t("mobile.savedLogins.matches")} disabled={busy} onPress={() => run(confirmSavedValuesCode)} />
    </Card>
  );
}

function ProblemCard() {
  const t = useT();
  const { busy, run } = useSavedLoginsAction();
  return (
    <Card title={t("mobile.savedLogins.problem")}>
      <StartOver disabled={busy} run={run} />
    </Card>
  );
}

function UseAnother({ disabled, run }: { disabled: boolean; run: Run }) {
  const t = useT();
  return <LinkAction label={t("mobile.savedLogins.useAnother")} disabled={disabled} onPress={() => run(askSavedValuesAgain)} />;
}

function StartOver({ disabled, run }: { disabled: boolean; run: Run }) {
  const t = useT();
  return (
    <LinkAction
      label={t("mobile.savedLogins.startOver")}
      disabled={disabled}
      onPress={async () => {
        tapLight();
        const choice = await phoneSheet({
          title: t("mobile.savedLogins.startOverTitle"),
          message: t("mobile.savedLogins.startOverBody"),
          actions: [{ id: "start-over", label: t("mobile.savedLogins.startOver") }],
          destructive: "start-over",
          cancel: t("mobile.common.cancel"),
          alert: true,
        });
        if (choice === "start-over") run(startSavedValuesOver);
      }}
    />
  );
}

const CODE_MARK = "⁣";

/** "Check that {name} shows {code}", the code big and in tabular figures. */
function CodeLine({ name, code }: { name: string; code: string }) {
  const t = useT();
  const c = useRn();
  const [before = "", after = ""] = t("mobile.savedLogins.compare", { name, code: CODE_MARK }).split(CODE_MARK);
  return (
    <text
      {...LOOK.codeLine}
      color={c.text}
      label={t("mobile.savedLogins.compare", { name, code: code.replace(/\D/g, "").split("").join(" ") })}
      spans={[{ t: before }, { t: code.replace(" ", " "), w: 600, s: 22 }, { t: after }]}
      features="'tnum' 1"
    />
  );
}

/** Cards drawn above the chat's composer (SavedLoginsChatCards) sit over the scrolling chat, so they take the ask card's solid panel surface. */
export const SavedLoginsInChat = createContext(false);

function Card({ title, line, children }: { title: ReactNode; line?: ReactNode; children?: ReactNode }) {
  const c = useRn();
  const tokens = useTokens();
  const inChat = useContext(SavedLoginsInChat);
  const surface = floatingCard(tokens);
  const look = inChat
    ? { ...surface, radius: 22 }
    : { fill: c.dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.032)", border: c.border, radius: 13 };
  return (
    <col w="full" {...look} gap={12} pad={15}>
      <col gap={4}>
        {typeof title === "string" ? (
          <text {...LOOK.title} color={c.text}>
            {title}
          </text>
        ) : (
          title
        )}
        {typeof line === "string" ? (
          <text {...LOOK.body} color={c.textMuted}>
            {line}
          </text>
        ) : (
          line
        )}
      </col>
      {children ? (
        <row align="center" wrap gap={8} justify="end">
          {children}
        </row>
      ) : null}
    </col>
  );
}

function Action({ label, onPress, disabled, primary = false }: { label: string; onPress: () => void; disabled: boolean; primary?: boolean }) {
  const c = useRn();
  return (
    <row
      role="button"
      label={label}
      focusable={!disabled}
      disabled={disabled}
      minH={34}
      px={primary ? 14 : 13}
      radius={radius.md}
      center
      fill={primary ? c.accent : c.dark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.06)"}
      opacity={disabled ? 0.48 : 1}
      pressScale={0.97}
      onPress={disabled ? undefined : onPress}
    >
      <text {...(primary ? LOOK.action : LOOK.secondary)} color={primary ? c.accentForeground : c.text} maxLines={1}>
        {label}
      </text>
    </row>
  );
}

function LinkAction({ label, onPress, disabled }: { label: string; onPress: () => void; disabled: boolean }) {
  return <Button size="sm" label={label} disabled={disabled} onPress={onPress} />;
}
