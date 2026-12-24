import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import type { UserAsk, UserAskAnswerFieldValue, UserAskField, UserAskSecureInputDetail } from "@stella/contracts/user-ask";
import { USER_ASK_MAX_NOTE, userAskFieldInputKind, userAskOffersRemember } from "@stella/contracts/user-ask";
import { userAskSecureRecord } from "@stella/contracts/user-ask-deck";
import { useT } from "@/shared/i18n";
import { settingsPlace } from "@/global/settings/settings-place";
import { answerUserAsk, declineUserAsk, recordUserAskAnswer, useUserAskRemainingMs } from "@/features/user-ask/user-ask-store";
import { formatRemaining } from "@/features/user-ask/format-remaining";
import { useRememberHere } from "@/features/user-ask/remember-here";
import { Button, Checkbox, Icon, Icons, Select, TextField, type TextFieldProps } from "../../kit";
import { APP_TRACKING, derive, fontSize, mixOklch, radius, useTokens } from "../../theme";
import { floatingCard } from "../surfaces";
import { useComposerFocusReturn } from "../composer-focus-return";
import { composerPadX } from "../Composer";

const NARROW_W = 600;

/** A card that just appeared ignores taps, clicks and answer keys this long, so it can't take a tap meant for what was under it. */
export const USER_ASK_ARM_MS = 900;

/** Opacity of a card's answers while it arms; they fade to full as it starts taking answers. */
export const USER_ASK_UNARMED_OPACITY = 0.4;

/** False for USER_ASK_ARM_MS after the card shows `armKey` (on mount, and again whenever the key changes). */
export function useUserAskArmed(armKey: string | number): boolean {
  const [armedFor, setArmedFor] = useState<string | number | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setArmedFor(armKey), USER_ASK_ARM_MS);
    return () => clearTimeout(timer);
  }, [armKey]);
  return armedFor === armKey;
}

export const useUserAskLook = () => {
  const t = useTokens();
  return derive(t, "user-ask", (k) => ({
    iconFill: mixOklch(k.c.foreground, 6, "transparent"),
    optionHover: mixOklch(k.c.foreground, 5, "transparent"),
    divider: mixOklch(k.c.foreground, 9, "transparent"),
    navHover: mixOklch(k.c.foreground, 7, "transparent"),
  }));
};

export function UserAskFrame({ label, gap = 12, onLayoutNarrow, keys, onKey, children }: { label?: string; gap?: number; onLayoutNarrow?: (narrow: boolean) => void; keys?: string[]; onKey?: (k: { key: string; chord: string }) => void; children: ReactNode }) {
  const t = useTokens();
  const surface = floatingCard(t);
  const [narrow, setNarrow] = useState(false);
  const [chatW, setChatW] = useState(0);
  const onFocusWithin = useComposerFocusReturn();
  return (
    <row
      w="full"
      justify="center"
      px={composerPadX(chatW)}
      mb={10}
      onFocusWithin={onFocusWithin}
      onSize={(r) => {
        setChatW(r.w);
        const next = r.w < NARROW_W;
        if (next !== narrow) {
          setNarrow(next);
          onLayoutNarrow?.(next);
        }
      }}
    >
      <col
        role="group"
        label={label}
        w="full"
        maxW={800}
        gap={gap}
        pt={narrow ? 16 + 1 : 18 + 1}
        pb={narrow ? 10 + 1 : 12 + 1}
        px={narrow ? 14 + 1 : 18 + 1}
        radius={radius["4xl"]}
        fx={surface.fx}
        fill={surface.fill}
        border={surface.border}
        shadows={surface.shadows}
        focusable={Boolean(keys)}
        keys={keys}
        onKey={onKey}
        enter={surface.enter}
      >
        {children}
      </col>
    </row>
  );
}

export function UserAskError({ children, size = fontSize.base }: { children: ReactNode; size?: number }) {
  const t = useTokens();
  return (
    <row role="alert" align="center" gap={6}>
      <Icon icon={Icons.stella.AlertCircle} size={size} color={t.c.danger} />
      <text size={fontSize.base} lineHeight={fontSize.base * 1.45} tracking={APP_TRACKING} color={t.c.danger}>
        {children}
      </text>
    </row>
  );
}

export function UserAskTiming({ ask, label }: { ask: UserAsk; label?: (remaining: string, ms: number) => string }) {
  const t = useT();
  const tokens = useTokens();
  const remainingMs = useUserAskRemainingMs(ask.blocking ? undefined : ask.deadlineAt);
  if (remainingMs === null) return null;
  const time = formatRemaining(remainingMs);
  return (
    <row role="timer" label={t("userAsk.deadline.remaining", { time })} align="center" gap={5} shrink={false}>
      <Icon icon={Icons.stella.Clock} size={13} color={tokens.c.textMuted} />
      <text size={fontSize.base} color={tokens.c.textWeak} nowrap features="'tnum' 1">
        {label ? label(time, remainingMs) : time}
      </text>
    </row>
  );
}

type FieldInput = { type: string; maxLength?: number } & Pick<TextFieldProps, "inputMode" | "autofill" | "autocapitalize" | "autocorrect">;

/** Logins, codes and card details are typed as is: no autocorrect or capitals, and the keyboard that fits. */
const AS_TYPED = { autocapitalize: "none", autocorrect: false } as const;

const inputPropsForField = (field: UserAskField): FieldInput => {
  const masked = field.type === "secret" ? "password" : "text";
  switch (userAskFieldInputKind(field)) {
    case "one_time_code":
      return { type: "text", maxLength: 12, autofill: "one-time-code", ...AS_TYPED };
    case "card_number":
      return { type: masked, maxLength: 23, inputMode: "numeric" };
    case "card_expiry":
      return { type: "text", maxLength: 7, ...AS_TYPED };
    case "card_cvc":
      return { type: masked, maxLength: 4, inputMode: "numeric" };
    case "postal_code":
      return { type: masked, maxLength: 12, autofill: "postal-code", autocapitalize: "characters", autocorrect: false };
    case "email":
      return { type: masked, inputMode: "email", autofill: "email" };
    case "username":
      return { type: masked, autofill: "username", ...AS_TYPED };
    case "password":
      return { type: masked, autofill: "current-password", ...AS_TYPED };
    default:
      return { type: masked };
  }
};

const UserAskHeaderTiming = memo(function UserAskHeaderTiming({ ask, narrow }: { ask: UserAsk; narrow: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const remainingMs = useUserAskRemainingMs(ask.blocking ? undefined : ask.deadlineAt);
  const timing = ask.blocking
    ? t("userAsk.blocking")
    : remainingMs === null
      ? null
      : remainingMs === 0
        ? t("userAsk.deadline.closing")
        : t("userAsk.deadline.closes", { time: formatRemaining(remainingMs) });
  if (!timing || (narrow && ask.blocking)) return null;
  return (
    <row align="center" gap={5} shrink={false} w={narrow ? "full" : undefined}>
      {ask.blocking ? null : <Icon icon={Icons.stella.Clock} size={13} color={tokens.c.textMuted} />}
      <text size={fontSize.base} color={ask.blocking ? tokens.c.textStrong : tokens.c.textWeak} nowrap features="'tnum' 1">
        {timing}
      </text>
    </row>
  );
});

const UserAskHeader = memo(function UserAskHeader({ ask, title, detail, narrow }: { ask: UserAsk; title: string; detail?: string; narrow: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const look = useUserAskLook();
  return (
    <row w="full" align="start" wrap gap={12} rowGap={6}>
      <box w={32} h={32} radius={radius.lg} fill={look.iconFill} center shrink={false}>
        <Icon icon={Icons.stella.Lock} size={16} color={tokens.c.textStrong} />
      </box>
      <col grow={1} minW={0}>
        <text size={fontSize.base} weight={500} lineHeight={fontSize.base * 1.45} tracking={APP_TRACKING} color={tokens.c.textWeak}>
          {ask.agentLabel ?? t("userAsk.eyebrow.secureInput")}
        </text>
        <text mt={2} size={fontSize.xl} weight={600} lineHeight={fontSize.xl * 1.35} tracking={-0.17} color={tokens.c.textStrong} role="heading">
          {title}
        </text>
        {detail ? (
          <text mt={6} size={fontSize.md} lineHeight={fontSize.md * 1.5} tracking={APP_TRACKING} color={tokens.c.textWeak}>
            {detail}
          </text>
        ) : null}
      </col>
      <UserAskHeaderTiming ask={ask} narrow={narrow} />
    </row>
  );
});

function PrivacyBadge({ sensitive, relayed }: { sensitive: boolean; relayed: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const color = sensitive ? tokens.c.textBase : tokens.c.textWeak;
  return (
    <row
      align="center"
      gap={4}
      shrink={false}
      title={t(sensitive ? (relayed ? "userAsk.secureInput.relayedPrivateNote" : "userAsk.secureInput.privateNote") : "userAsk.secureInput.sharedNote")}
    >
      <Icon icon={sensitive ? Icons.stella.Lock : Icons.stella.Eye} size={11} color={color} />
      <text size={fontSize.sm} lineHeight={fontSize.sm * 1.45} tracking={APP_TRACKING} color={color} nowrap>
        {t(sensitive ? "userAsk.secureInput.privateBadge" : "userAsk.secureInput.sharedBadge")}
      </text>
    </row>
  );
}

function UserAskFieldRow({ field, value, busy, relayed, onValueChange, onSubmit }: { field: UserAskField; value: string; busy: boolean; relayed: boolean; onValueChange: (next: string) => void; onSubmit: () => void }) {
  const t = useT();
  const tokens = useTokens();
  const label = field.optional ? `${field.label} · ${t("userAsk.secureInput.optional")}` : field.label;
  const input = inputPropsForField(field);
  return (
    <col gap={5} minW={0} grow={1}>
      <row w="full" wrap align="start" justify="between" gap={8} rowGap={2} minW={0}>
        <text mt={1.2} size={fontSize.sm} weight={500} lineHeight={fontSize.sm * 1.45} tracking={APP_TRACKING} color={tokens.c.textBase} truncate nowrap shrink={false} maxW="full">
          {label}
        </text>
        <PrivacyBadge sensitive={field.sensitive} relayed={relayed} />
      </row>
      {field.type === "choice" ? (
        <Select
          id={`user-ask-field-${field.id}`}
          label={label}
          hideLabel
          value={value}
          placeholder={t("userAsk.secureInput.choosePlaceholder")}
          disabled={busy}
          w="full"
          options={(field.choices ?? []).map((choice) => ({ value: choice.id, label: choice.label }))}
          onValueChange={onValueChange}
        />
      ) : (
        <box w="full" maxW={field.type === "code" ? 176 : undefined}>
          <TextField
            id={`user-ask-field-${field.id}`}
            label={label}
            hideLabel
            description={field.hint}
            secure={input.type === "password"}
            maxLength={input.maxLength}
            inputMode={input.inputMode}
            autofill={input.autofill}
            autocapitalize={input.autocapitalize}
            autocorrect={input.autocorrect}
            spellcheck={false}
            placeholder={field.placeholder}
            value={value}
            disabled={busy}
            code={field.type === "code"}
            onValueChange={onValueChange}
            onSubmit={onSubmit}
          />
        </box>
      )}
    </col>
  );
}

export function AskTextArea({ value, placeholder, disabled, maxLength, size = fontSize.lg, py = 8.5, autoFocus, onChange, onEnter, onFocus }: { value: string; placeholder: string; disabled: boolean; maxLength?: number; size?: number; py?: number; autoFocus?: boolean; onChange: (next: string) => void; onEnter: () => void; onFocus?: (focused: boolean) => void }) {
  const tokens = useTokens();
  return (
    <input
      multiline
      minLines={1}
      maxH={160}
      grow={1}
      minW={0}
      py={py}
      value={value}
      placeholder={placeholder}
      placeholderColor={tokens.c.textWeak}
      label={placeholder}
      readOnly={disabled}
      size={size}
      lineHeight={size * 1.4}
      family="sans"
      tracking={-0.01 * size}
      color={tokens.c.textStrong}
      caretColor={tokens.c.textStrong}
      onInput={(next) => onChange(maxLength ? next.slice(0, maxLength) : next)}
      autoFocus={autoFocus}
      onSubmit={() => onEnter()}
      onFocus={onFocus ? (focused) => onFocus(focused) : undefined}
    />
  );
}

function UserAskSecureInputBody({
  detail,
  relayed,
  canRemember,
  replaces,
  busy,
  armed,
  narrow,
  onAnswerFields,
  onDecline,
}: {
  detail: UserAskSecureInputDetail;
  relayed: boolean;
  canRemember: boolean;
  replaces: boolean;
  busy: boolean;
  armed: boolean;
  narrow: boolean;
  onAnswerFields: (fields: readonly UserAskAnswerFieldValue[], remember: boolean | undefined, note: string) => void;
  onDecline: (note: string) => void;
}) {
  const t = useT();
  const tokens = useTokens();
  const [values, setValues] = useState<Record<string, string>>({});
  const offersRemember = canRemember && userAskOffersRemember(detail);
  const [remember, setRemember] = useState(true);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState<string | null>(null);
  const [noteFocused, setNoteFocused] = useState(false);
  const [noteHovered, setNoteHovered] = useState(false);

  const submit = () => {
    if (busy || !armed) return;
    const blank = detail.fields.find((field) => !field.optional && !(values[field.id] ?? "").trim());
    if (blank) {
      setMissing(t("userAsk.secureInput.required", { label: blank.label }));
      return;
    }
    setMissing(null);
    onAnswerFields(
      detail.fields
        .map((field) => ({ field, value: (values[field.id] ?? "").trim() }))
        .filter((entry) => entry.value.length > 0)
        .map((entry): UserAskAnswerFieldValue => ({ fieldId: entry.field.id, kind: "plain", value: entry.value })),
      offersRemember ? remember : undefined,
      note.trim(),
    );
  };

  const saveNote = detail.save?.replacing
    ? t(replaces ? "userAsk.secureInput.replacing" : "userAsk.secureInput.savedFailed", { label: detail.save.label })
    : detail.save?.usingSaved
      ? t("userAsk.secureInput.usingSaved", { label: detail.save.label })
      : null;

  return (
    <col w="full">
      <col w="full" gap={10} pl={narrow ? 0 : 44}>
        {saveNote ? (
          <row role="note" align="center" gap={6}>
            <Icon icon={Icons.stella.KeyRound} size={12} color={tokens.c.textBase} />
            <text size={fontSize.sm} lineHeight={fontSize.sm * 1.45} color={tokens.c.textBase}>
              {saveNote}
            </text>
          </row>
        ) : null}
        <row w="full" wrap gap={12} rowGap={10}>
          {detail.fields.map((field) => (
            <UserAskFieldRow
              key={field.id}
              field={field}
              busy={busy}
              relayed={relayed}
              value={values[field.id] ?? ""}
              onValueChange={(next) => setValues((current) => ({ ...current, [field.id]: next }))}
              onSubmit={submit}
            />
          ))}
        </row>
        {missing ? <UserAskError size={12}>{missing}</UserAskError> : null}
        <row w="full" minH={36} mt={-2} px={12} radius={radius.xl} fill={noteFocused || noteHovered ? tokens.c.selectFill : undefined} onHover={setNoteHovered} motion={{ dur: 0.12, bounce: 0 }}>
          <AskTextArea value={note} placeholder={t("userAsk.secureInput.note")} disabled={busy} maxLength={USER_ASK_MAX_NOTE} size={fontSize.base} py={8} onChange={setNote} onEnter={submit} onFocus={setNoteFocused} />
        </row>
        <row w="full" align="center" justify="end" gap={6} wrap>
          {offersRemember ? (
            <row grow={1} minW={0} shrink>
            <Checkbox
              id="user-ask-remember"
              checked={remember}
              disabled={busy}
              onCheckedChange={setRemember}
              label={t(relayed ? "userAsk.secureInput.rememberRelayed" : "userAsk.secureInput.remember")}
              title={
                remember
                  ? t("userAsk.secureInput.rememberOn", { label: detail.save?.label ?? "", place: settingsPlace(t, "settings.secureValues.title") })
                  : t("userAsk.secureInput.rememberOff")
              }
            />
            </row>
          ) : null}
          <row align="center" gap={6} shrink={false} opacity={armed ? 1 : USER_ASK_UNARMED_OPACITY} motion={{ dur: 0.2, bounce: 0 }}>
            <Button variant="secondary" size="lg" disabled={busy} onPress={() => armed && onDecline(note.trim())}>
              {t("userAsk.secureInput.decline")}
            </Button>
            <Button variant="primary" size="lg" disabled={busy} onPress={submit}>
              {busy ? t("userAsk.secureInput.submitting") : t("userAsk.secureInput.submit")}
            </Button>
          </row>
        </row>
      </col>
    </col>
  );
}

export function UserAskSecureInputCard({ ask, detail }: { ask: UserAsk; detail: UserAskSecureInputDetail }) {
  const t = useT();
  const armed = useUserAskArmed(ask.askId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  const here = useRememberHere(ask, detail);

  const send = useCallback(
    async (fields: readonly UserAskAnswerFieldValue[], wanted: boolean | undefined, note: string) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      // What this device keeps itself is kept before the answer goes, so the answer says what happened.
      const kept = here && wanted ? await here.save(fields) : null;
      const remember = here ? (kept?.saved ?? false) : wanted;
      const ok = await answerUserAsk({ askId: ask.askId, revision: ask.revision, kind: "fields", fields, ...(remember === undefined ? {} : { remember }), ...(note ? { note } : {}) });
      if (!ok) {
        setError(t("userAsk.errors.answer"));
        setBusy(false);
        return;
      }
      recordUserAskAnswer(ask.conversationId, userAskSecureRecord(ask, "provided", note));
      kept?.answered();
    },
    [ask, busy, here, t],
  );

  const decline = useCallback(
    async (note: string) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      if (!(await declineUserAsk(ask.askId, note))) {
        setError(t("userAsk.errors.decline"));
        setBusy(false);
        return;
      }
      recordUserAskAnswer(ask.conversationId, userAskSecureRecord(ask, "declined", note));
    },
    [ask, busy, t],
  );

  return (
    <UserAskFrame label={detail.purpose} onLayoutNarrow={setNarrow}>
      <UserAskHeader ask={ask} title={detail.purpose} detail={detail.detail} narrow={narrow} />
      <UserAskSecureInputBody detail={detail} relayed={ask.relayed === true} canRemember={here?.offered ?? true} replaces={here?.replaces ?? true} busy={busy} armed={armed} narrow={narrow} onAnswerFields={(fields, remember, note) => void send(fields, remember, note)} onDecline={(note) => void decline(note)} />
      {error ? <UserAskError>{error}</UserAskError> : null}
    </UserAskFrame>
  );
}

