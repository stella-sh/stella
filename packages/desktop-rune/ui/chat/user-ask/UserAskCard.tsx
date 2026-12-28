import { deliverPhoneCard, useCardError, usePhoneDeliveries } from "@/features/user-ask/phone-delivery";
import { useComposerCardWidth } from "../ComposerCardColumn";
import { createContext, memo, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import type { UserAsk, UserAskAnswerFieldValue, UserAskField, UserAskSecureInputDetail } from "@stella/contracts/user-ask";
import { USER_ASK_MAX_NOTE, userAskFieldInputKind, userAskOffersRemember } from "@stella/contracts/user-ask";
import { userAskSecureRecord } from "@stella/contracts/user-ask-deck";
import { useT } from "@/shared/i18n";
import { settingsPlace } from "@/global/settings/settings-place";
import { type UserAskSendResult, declineUserAsk, recordUserAskAnswer, sendUserAskAnswer, useUserAskRemainingMs } from "@/features/user-ask/user-ask-store";
import { formatRemaining } from "@/features/user-ask/format-remaining";
import { useRememberHere, useSavedHere, type SavedHere } from "@/features/user-ask/remember-here";
import { APP_TRACKING, Button, Form, NativeCheckbox, Select, T, TextField } from "../../kit/compat";
import { Icon, Icons } from "../../kit";
import { derive, fontSize, mix, mixOklch, radius, useTokens } from "../../theme";
import { floatingCard } from "../surfaces";
import { onPhone } from "../../shell/phone";
import type { InputProps as RuneInputProps, Layout } from "../../../host/rune-jsx/props";

/** The phone ask card's corner, concentric with the composer pill around it. */
const ASK_CARD_RADIUS = 22;

const NARROW_W = 600;
const ACTION_TEXT = { size: fontSize.md, weight: 500, lineHeight: 24, tracking: 0 };

export const useUserAskLook = () => {
  const t = useTokens();
  return derive(t, "user-ask", (k) => ({
    iconFill: mixOklch(k.c.foreground, 6, "transparent"),
    optionHover: mixOklch(k.c.foreground, 5, "transparent"),
    divider: mixOklch(k.c.foreground, 9, "transparent"),
    navHover: mixOklch(k.c.foreground, 7, "transparent"),
    skipHover: mixOklch(k.c.foreground, 6, "transparent"),
    submitHover: mix(k.c.foreground, 10, k.c.interactive),
    declineFill: mix(k.c.foreground, 7, "transparent"),
    declineHover: mix(k.c.foreground, 11, "transparent"),
    declinePress: mix(k.c.foreground, 15, "transparent"),
  }));
};

/** `.user-ask`: the card centred over the composer at min(50rem, 100% − 96px), in legible glass so the chat behind never reads through. */
/** `shrinks`: the card may get shorter than its content, which then scrolls inside it (the phone's
 *  composer stack, which stops under the top bar). `overlay` floats over the card without taking room. */
export function UserAskFrame({ dismissed, label, gap = 12, keys, onKey, shrinks, overlay, children }: { dismissed?: boolean; label?: string; gap?: number; keys?: string[]; onKey?: (k: { key: string; chord: string }) => void; shrinks?: boolean; overlay?: ReactNode; children: ReactNode }) {
  const t = useTokens();
  const surface = floatingCard(t);
  const narrow = useComposerCardWidth() < NARROW_W;
  return (
    <row
      w="full"
      justify="center"
      hidden={dismissed}
      absolute={dismissed ? { top: 0, left: 0 } : undefined}
      px={narrow ? 8 : 48}
      mb={10}
      shrink={shrinks}
      minH={shrinks ? 0 : undefined}
    >
      <col
        role="group"
        label={label}
        w="full"
        maxW={800}
        shrink={shrinks}
        minH={shrinks ? 0 : undefined}
        gap={gap}
        pt={narrow ? 16 + 1 : 18 + 1}
        pb={narrow ? 10 + 1 : 12 + 1}
        px={narrow ? 14 + 1 : 18 + 1}
        radius={ASK_CARD_RADIUS}
        fx={surface.fx}
        fill={surface.fill}
        border={surface.border}
        shadows={surface.shadows}
        focusable={Boolean(keys)}
        keys={keys}
        onKey={onKey}
        enter={onPhone() ? "none" : surface.enter}
      >
        {children}
        {overlay}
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
      <Icon icon={Icons.stella.Clock} size={13} color={tokens.c.textWeak} />
      <text size={fontSize.base} color={tokens.c.textWeak} nowrap features="'tnum' 1">
        {label ? label(time, remainingMs) : time}
      </text>
    </row>
  );
}

type FieldInput = { type: string; maxLength?: number } & Pick<RuneInputProps, "inputMode" | "autofill" | "autocapitalize" | "autocorrect">;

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
      {ask.blocking ? null : <Icon icon={Icons.stella.Clock} size={13} color={tokens.c.textWeak} />}
      <text size={fontSize.base} color={ask.blocking ? tokens.c.textStrong : tokens.c.textWeak} nowrap features="'tnum' 1">
        {timing}
      </text>
    </row>
  );
});

/** A phone shows this many lines of a long request's title until it's tapped, so the fields and the
 *  buttons stay in view above the keyboard. */
const PHONE_TITLE_LINES = 3;
const LONG_TITLE_CHARS = 90;

const UserAskHeader = memo(function UserAskHeader({ ask, title, detail, narrow }: { ask: UserAsk; title: string; detail?: string; narrow: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const look = useUserAskLook();
  const clamps = onPhone() && title.length > LONG_TITLE_CHARS;
  const [titleOpen, setTitleOpen] = useState(false);
  return (
    <row w="full" align="start" wrap gap={12} rowGap={6}>
      <box w={32} h={32} radius={radius.lg} fill={look.iconFill} center shrink={false}>
        <Icon icon={Icons.stella.Lock} size={16} color={tokens.c.textStrong} />
      </box>
      <col grow={1} minW={0}>
        <text size={fontSize.base} weight={500} lineHeight={fontSize.base * 1.45} tracking={APP_TRACKING} color={tokens.c.textWeak}>
          {ask.agentLabel ?? t("userAsk.eyebrow.secureInput")}
        </text>
        <text
          mt={2}
          size={fontSize.xl}
          weight={600}
          lineHeight={fontSize.xl * 1.35}
          tracking={-0.17}
          color={tokens.c.textStrong}
          role="heading"
          maxLines={clamps && !titleOpen ? PHONE_TITLE_LINES : undefined}
          truncate={clamps && !titleOpen ? "end" : undefined}
          onPress={clamps ? () => setTitleOpen((open) => !open) : undefined}
        >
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

/**
 * The phone card's scroll viewport in window points, null while nothing scrolls. A phone field is a
 * native text view laid over the card, and a native view isn't clipped by the card's scroll: one
 * scrolled out of sight would still draw (and take taps) over the buttons, the composer or the
 * chat. So a field is the real native field only while it's wholly in view (or has focus), and
 * otherwise a drawn look-alike that turns into the real one, focused, when tapped.
 */
const PhoneCardViewport = createContext<{ top: number; bottom: number } | null>(null);

function useWhollyInView(): [(r: Layout) => void, boolean] {
  const viewport = useContext(PhoneCardViewport);
  const rect = useRef<Layout | null>(null);
  const [inView, setInView] = useState(true);
  const judge = (r: Layout | null) => !viewport || !r || (r.y >= viewport.top - 0.5 && r.y + r.h <= viewport.bottom + 0.5);
  const onLayout = (r: Layout) => {
    rect.current = r;
    const next = judge(r);
    setInView((was) => (was === next ? was : next));
  };
  // The viewport itself moved (the keyboard, the card's room): judge the last rect against it.
  const now = judge(rect.current);
  return [onLayout, viewport ? inView && now : true];
}

/** A field's look while it's out of view: its frame, and its text, dots or placeholder, drawn. */
function FieldLookalike({ text, placeholder, masked, mono, minH = 34, px = 13, radius: r = 8, border, onPress }: { text: string; placeholder?: string; masked: boolean; mono?: boolean; minH?: number; px?: number; radius?: number; border?: boolean; onPress: () => void }) {
  const tokens = useTokens();
  const shown = text ? (masked ? "\u2022".repeat(text.length) : text) : (placeholder ?? "");
  return (
    <row w="full" minH={minH} px={px} align="center" radius={r} fill={border ? tokens.c.background : undefined} border={border ? tokens.c.border : undefined} onPress={onPress}>
      <text size={border ? fontSize.md : fontSize.base} family={mono && text ? "mono" : "sans"} tracking={mono && text ? 0.14 * fontSize.md : APP_TRACKING} color={text ? tokens.c.foreground : tokens.c.mutedForeground} maxLines={1} truncate>
        {shown}
      </text>
    </row>
  );
}

const CODE_INPUT = { family: "mono", em: 0.14 } as const;
const PHONE_FIELD_FRAME = { pl: 13, pr: 13 } as const;
const PHONE_INPUT = { px: 0 } as const;
const PHONE_CODE_INPUT = { ...CODE_INPUT, px: 0 } as const;

function UserAskFieldRow({ field, value, busy, relayed, narrow, onStart, onValueChange }: { field: UserAskField; value: string; busy: boolean; relayed: boolean; narrow: boolean; onStart: () => void; onValueChange: (next: string) => void }) {
  const t = useT();
  const phone = onPhone();
  const [trackView, inView] = useWhollyInView();
  const [focused, setFocused] = useState(false);
  const [wantFocus, setWantFocus] = useState(false);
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
          aria-label={label}
          value={value}
          placeholder={t("userAsk.secureInput.choosePlaceholder")}
          disabled={busy}
          w="full"
          options={(field.choices ?? []).map((choice) => ({ value: choice.id, label: choice.label }))}
          onValueChange={onValueChange}
        />
      ) : (
        <box w="full" maxW={field.type === "code" && !narrow ? 176 : undefined} onLayout={phone ? trackView : undefined}>
          {phone && !inView && !focused && !wantFocus ? (
            <FieldLookalike text={value} placeholder={field.placeholder} masked={input.type === "password"} mono={field.type === "code"} radius={radius.md} border onPress={busy ? () => {} : () => { onStart(); setWantFocus(true); }} />
          ) : (
          <TextField
            label={label}
            hideLabel
            aria-label={label}
            description={field.hint}
            type={input.type}
            maxLength={input.maxLength}
            spellCheck={false}
            inputMode={input.inputMode}
            autoComplete={input.autofill}
            autoCapitalize={input.autocapitalize}
            autoCorrect={input.autocorrect === undefined ? undefined : input.autocorrect ? "on" : "off"}
            placeholder={field.placeholder}
            value={value}
            disabled={busy}
            // On a phone the field's side padding sits on its frame, not in the input: iOS's one-line
            // native field (UITextField, 1.1.8) draws its text from its own left edge whatever the
            // padding, so the code sat on the border and jumped 12 pt as the field took focus.
            wrapperStyle={phone ? PHONE_FIELD_FRAME : undefined}
            inputStyle={field.type === "code" ? (phone ? PHONE_CODE_INPUT : CODE_INPUT) : phone ? PHONE_INPUT : undefined}
            autoFocus={wantFocus || undefined}
            onFocus={() => {
              onStart();
              setFocused(true);
            }}
            onBlur={() => {
              setFocused(false);
              setWantFocus(false);
            }}
            onChange={(event) => onValueChange(event.target.value)}
          />
          )}
        </box>
      )}
    </col>
  );
}

/** `.user-ask__other-input` in its `.user-ask__note` row, or as the deck's "something else" field. */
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
      autoFocus={autoFocus || undefined}
      size={size}
      lineHeight={size * 1.4}
      family="sans"
      tracking={-0.01 * size}
      color={tokens.c.textStrong}
      caretColor={tokens.c.textStrong}
      onInput={(next) => onChange(maxLength ? next.slice(0, maxLength) : next)}
      onSubmit={() => onEnter()}
      onFocus={onFocus ? (focused) => onFocus(focused) : undefined}
    />
  );
}

function UserAskSecureInputBody({
  header,
  detail,
  relayed,
  canRemember,
  saved,
  busy,
  narrow,
  onAnswerFields,
  onDecline,
}: {
  header: ReactNode;
  detail: UserAskSecureInputDetail;
  relayed: boolean;
  canRemember: boolean;
  saved: SavedHere | null;
  busy: boolean;
  narrow: boolean;
  onAnswerFields: (fields: readonly UserAskAnswerFieldValue[], remember: boolean | undefined, note: string, saved: SavedHere | null) => void;
  onDecline: (note: string) => void;
}) {
  const t = useT();
  const tokens = useTokens();
  const look = useUserAskLook();
  const [values, setValues] = useState<Record<string, string>>({});
  // Only the first suggestion can start selected. Neither a late result nor a changed
  // suggestion can take over a manual form or a press already in progress.
  const [choice, choose] = useState(saved?.choice);
  const using = saved?.choice === choice ? saved : null;
  const asked = using ? detail.fields.filter((field) => using.fills[field.id] === undefined) : detail.fields;
  const startTyping = () => {
    if (!using) choose(undefined);
  };
  const type = (id: string, next: string) => {
    // A native field also reports its text, unchanged, while it is being set up: that isn't typing.
    if (next !== (values[id] ?? "")) startTyping();
    setValues((current) => ({ ...current, [id]: next }));
  };
  const offersRemember = !using && canRemember && userAskOffersRemember(detail);
  const [remember, setRemember] = useState(true);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState<string | null>(null);

  const submit = () => {
    if (busy) return;
    const blank = asked.find((field) => !field.optional && !(values[field.id] ?? "").trim());
    if (blank) {
      setMissing(t("userAsk.secureInput.required", { label: blank.label }));
      return;
    }
    setMissing(null);
    onAnswerFields(
      detail.fields
        .map((field) => ({ field, value: using?.fills[field.id] ?? (values[field.id] ?? "").trim() }))
        .filter((entry) => entry.value.length > 0)
        .map((entry): UserAskAnswerFieldValue => ({ fieldId: entry.field.id, kind: "plain", value: entry.value })),
      offersRemember ? remember : undefined,
      note.trim(),
      using,
    );
  };

  const saveNote = using
    ? null
    : detail.save?.replacing
    ? t("userAsk.secureInput.replacing", { label: detail.save.label })
    : detail.save?.usingSaved
      ? t("userAsk.secureInput.usingSaved", { label: detail.save.label })
      : null;

  // On a phone the card can be squeezed under the top bar (the composer stack's room): the header,
  // fields and note then scroll inside it and the buttons stay put under them.
  const phone = onPhone();
  const [viewport, setViewport] = useState<{ top: number; bottom: number } | null>(null);
  const trackViewport = useCallback((r: Layout) => {
    setViewport((was) => (was && Math.abs(was.top - r.y) < 0.5 && Math.abs(was.bottom - (r.y + r.h)) < 0.5 ? was : { top: r.y, bottom: r.y + r.h }));
  }, []);
  // Keep only the draft hooks alive for a failed delivery; native text fields
  // must actually unmount to resign the keyboard and stop intercepting taps.
  if (phone && busy) return null;
  return (
    <PhoneCardViewport.Provider value={phone ? viewport : null}>
    <Form onSubmit={submit} gap={10} shrink={phone} minH={phone ? 0 : undefined}>
      {/* The scroll clips at its edges: 3 pt each side (given back by the margin) keep a field's focus ring whole. */}
      <col w="full" gap={12} scrollY={phone} shrink={phone} minH={phone ? 0 : undefined} px={phone ? 3 : undefined} mx={phone ? -3 : undefined} onLayout={phone ? trackViewport : undefined}>
        {header}
        <col w="full" gap={narrow ? 8 : 10} pl={narrow ? 0 : 44}>
          {saveNote ? (
            <row role="note" align="center" gap={6}>
              <Icon icon={Icons.stella.KeyRound} size={12} color={tokens.c.textBase} />
              <text size={fontSize.sm} lineHeight={fontSize.sm * 1.45} color={tokens.c.textBase}>
                {saveNote}
              </text>
            </row>
          ) : null}
          {using ? <UserAskSaved saved={using} fields={detail.fields} partly={asked.length > 0} /> : null}
          {asked.length === 0 ? null : narrow ? (
            // One field to a line, each the card's full width.
            <col w="full" gap={12}>
              {asked.map((field) => (
                <UserAskFieldRow
                  key={field.id}
                  field={field}
                  busy={busy}
                  relayed={relayed}
                  narrow
                  value={values[field.id] ?? ""}
                  onStart={startTyping}
                  onValueChange={(next) => type(field.id, next)}
                />
              ))}
            </col>
          ) : (
            <row w="full" wrap gap={12} rowGap={10}>
              {asked.map((field) => (
                <UserAskFieldRow
                  key={field.id}
                  field={field}
                  busy={busy}
                  relayed={relayed}
                  narrow={false}
                  value={values[field.id] ?? ""}
                  onStart={startTyping}
                  onValueChange={(next) => type(field.id, next)}
                />
              ))}
            </row>
          )}
          {saved ? (
            <row w="full">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                minH={32}
                h={32}
                px={8}
                ml={-8}
                color={tokens.c.textBase}
                onClick={() => {
                  setMissing(null);
                  choose(using ? undefined : saved.choice);
                }}
              >
                <T {...ACTION_TEXT} nowrap>
                  {t(using ? "mobile.userAsk.typeInstead" : "mobile.userAsk.useSavedInstead")}
                </T>
              </Button>
            </row>
          ) : null}
          {missing ? <UserAskError size={12}>{missing}</UserAskError> : null}
          <UserAskNoteRow note={note} busy={busy} narrow={narrow} onStart={startTyping} onChange={setNote} onEnter={using ? () => {} : submit} />
        </col>
      </col>
      <row w="full" align="center" justify="end" gap={6} wrap shrink={false} pl={narrow ? 0 : 44}>
        {offersRemember ? (
          <row grow={1} minW={0} shrink>
          <row
            align="center"
            gap={7}
            minW={0}
            shrink
            cursor="pointer"
            title={
              remember
                ? t("userAsk.secureInput.rememberOn", { label: detail.save?.label ?? "", place: settingsPlace(t, "settings.secureValues.title") })
                : t("userAsk.secureInput.rememberOff")
            }
            onPress={busy ? undefined : () => setRemember((on) => !on)}
          >
            <NativeCheckbox w={14} h={14} checked={remember} disabled={busy} accent={tokens.c.textStrong} onChange={setRemember} label={t(relayed ? "userAsk.secureInput.rememberRelayed" : "userAsk.secureInput.remember")} />
            <text size={fontSize.sm} lineHeight={fontSize.sm * 1.45} tracking={APP_TRACKING} color={tokens.c.textBase} truncate nowrap minW={0}>
              {t(relayed ? "userAsk.secureInput.rememberRelayed" : "userAsk.secureInput.remember")}
            </text>
          </row>
          </row>
        ) : null}
        <row align="center" gap={6} shrink={using !== null} wrap={using ? true : undefined} justify={using ? "end" : undefined}>
          <Button
            type="button"
            variant="ghost"
            className="pill-btn user-ask__decline-btn"
            disabled={busy}
            minH={32}
            h={32}
            px={16 + 1}
            border="transparent"
            fill={look.declineFill}
            hover={look.declineHover}
            press={look.declinePress}
            color={tokens.c.textBase}
            onClick={() => onDecline(note.trim())}
          >
            <T {...ACTION_TEXT} nowrap>
              {t("userAsk.secureInput.decline")}
            </T>
          </Button>
          <Button key={using ? "saved" : "manual"} type="submit" variant="primary" className="pill-btn pill-btn--primary" disabled={busy} minH={phone ? 44 : 32} h={phone ? 44 : 32} pressScale={phone && !busy ? 0.94 : undefined} px={16 + 1}>
            <T {...ACTION_TEXT} nowrap>
              {t(busy ? "userAsk.secureInput.submitting" : using && asked.length === 0 ? "mobile.userAsk.useSaved" : "userAsk.secureInput.submit")}
            </T>
          </Button>
        </row>
      </row>
    </Form>
    </PhoneCardViewport.Provider>
  );
}

/** The saved login a card is answered with: its name and what it fills in, private values hidden. */
function UserAskSaved({ saved, fields, partly }: { saved: SavedHere; fields: readonly UserAskField[]; partly: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const line = { size: fontSize.sm, lineHeight: fontSize.sm * 1.45, tracking: APP_TRACKING };
  return (
    <col w="full" gap={6} minW={0}>
      <row align="center" gap={6}>
        <Icon icon={Icons.stella.KeyRound} size={12} color={tokens.c.textBase} />
        <text {...line} color={tokens.c.textBase}>
          {t("mobile.userAsk.savedHeading")}
        </text>
      </row>
      <text size={fontSize.md} weight={500} lineHeight={fontSize.md * 1.4} tracking={APP_TRACKING} color={tokens.c.textStrong}>
        {saved.label}
      </text>
      {fields
        .filter((field) => saved.fills[field.id] !== undefined)
        .map((field) => (
          <row key={field.id} w="full" justify="between" gap={12} minW={0}>
            <text {...line} color={tokens.c.textWeak} nowrap shrink={false}>
              {field.label}
            </text>
            <text {...line} color={tokens.c.textStrong} truncate nowrap minW={0} shrink>
              {field.sensitive ? "••••••••" : saved.fills[field.id]}
            </text>
          </row>
        ))}
      <text {...line} color={tokens.c.textBase}>
        {partly ? t("mobile.userAsk.usingSaved", { label: saved.label }) : t("mobile.userAsk.savedBody")}
      </text>
    </col>
  );
}

/** The note under the fields; its text lines up with theirs, close under them on a narrow card. */
function UserAskNoteRow({ note, busy, narrow, onStart, onChange, onEnter }: { note: string; busy: boolean; narrow: boolean; onStart: () => void; onChange: (next: string) => void; onEnter: () => void }) {
  const t = useT();
  const tokens = useTokens();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [wantFocus, setWantFocus] = useState(false);
  const [trackView, inView] = useWhollyInView();
  const phone = onPhone();
  const placeholder = t("userAsk.secureInput.note");
  return (
    <row w="full" minH={narrow ? 34 : 36} mt={narrow ? -4 : -2} px={narrow ? 13 : 12} radius={radius.xl} fill={focused || hovered ? tokens.c.selectFill : undefined} onHover={setHovered} motion={{ dur: 0.12, bounce: 0 }} onLayout={phone ? trackView : undefined}>
      {phone && !inView && !focused && !wantFocus ? (
        <FieldLookalike text={note} placeholder={placeholder} masked={false} minH={narrow ? 34 : 36} px={0} onPress={busy ? () => {} : () => setWantFocus(true)} />
      ) : (
        <AskTextArea
          value={note}
          placeholder={placeholder}
          disabled={busy}
          maxLength={USER_ASK_MAX_NOTE}
          size={fontSize.base}
          py={narrow ? 7 : 8}
          autoFocus={wantFocus}
          onChange={onChange}
          onEnter={onEnter}
          onFocus={(next) => {
            if (next) onStart();
            setFocused(next);
            if (!next) setWantFocus(false);
          }}
        />
      )}
    </row>
  );
}

/** A send that didn't go: a short banner over the card's top edge with ×, so the card keeps its height. */
function UserAskErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  const t = useT();
  const tokens = useTokens();
  const look = derive(tokens, "user-ask-error-banner", (k) => ({
    fill: mix(k.c.danger, k.dark ? 18 : 9, k.c.background),
    border: mix(k.c.danger, 35, "transparent"),
    closeHover: mix(k.c.danger, 14, "transparent"),
  }));
  return (
    <row
      absolute={{ left: 8, right: 8, top: 8 }}
      raise={3}
      role="alert"
      label={message}
      align="center"
      gap={8}
      pl={12}
      pr={4}
      py={4}
      minH={36}
      radius={radius["2xl"]}
      fill={look.fill}
      border={look.border}
      shadows={tokens.shadow.md}
      enter={{ opacity: 0, y: -4, dur: 0.18, bounce: 0 }}
      exit={{ opacity: 0, dur: 0.12, bounce: 0 }}
    >
      <Icon icon={Icons.stella.AlertCircle} size={15} color={tokens.c.danger} />
      <text grow={1} shrink minW={0} size={fontSize.sm} lineHeight={fontSize.sm * 1.4} tracking={APP_TRACKING} color={tokens.c.danger} maxLines={2} truncate="end">
        {message}
      </text>
      <box role="button" label={t("userAsk.errors.dismiss")} focusable w={28} h={28} radius={radius["2xl"]} center shrink={false} hover={look.closeHover} pressScale={0.92} onPress={onDismiss}>
        <Icon icon={Icons.stella.X} size={14} color={tokens.c.danger} />
      </box>
    </row>
  );
}
export function UserAskSecureInputCard({ ask, detail }: { ask: UserAsk; detail: UserAskSecureInputDetail }) {
  const t = useT();
  // The native return key and a tap can arrive before React commits disabled.
  const dismissed = usePhoneDeliveries().has(ask.askId);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useCardError();
  const narrow = useComposerCardWidth() < NARROW_W;
  const here = useRememberHere(ask, detail);
  const saved = useSavedHere(ask);

  const send = useCallback(
    async (fields: readonly UserAskAnswerFieldValue[], wanted: boolean | undefined, note: string, used: SavedHere | null) => {
      // A saved login only goes out for the account it was found in.
      if (used && !used.current()) {
        setError(t("userAsk.errors.answer"));
        return;
      }
      if (busy || submitting.current) return;
      submitting.current = true;
      setBusy(true);
      setError(null);
      const sent = await deliverPhoneCard<UserAskSendResult>(ask.askId, async (current) => {
        if (used && !used.current()) return { ok: false };
        const kept = here && wanted ? await here.save(fields) : null;
        if (!current() || (here && wanted && !kept)) return { ok: false };
        const remember = used ? (userAskOffersRemember(detail) ? here !== null : undefined) : here ? (kept?.saved ?? false) : wanted;
        const result = await sendUserAskAnswer({ askId: ask.askId, revision: ask.revision, kind: "fields", fields, ...(remember === undefined ? {} : { remember }), ...(note ? { note } : {}) });
        if (result.ok && current()) kept?.answered();
        return result;
      }, { ok: false });
      if (!sent.ok) {
        setError(sent.reason ?? t("userAsk.errors.answer"));
        submitting.current = false;
        setBusy(false);
        return;
      }
      recordUserAskAnswer(ask.conversationId, userAskSecureRecord(ask, "provided", note));
    },
    [ask, busy, detail, here, setError, t],
  );

  const decline = useCallback(
    async (note: string) => {
      if (busy || submitting.current) return;
      submitting.current = true;
      setBusy(true);
      setError(null);
      if (!(await deliverPhoneCard(ask.askId, () => declineUserAsk(ask.askId, note), false))) {
        setError(t("userAsk.errors.decline"));
        submitting.current = false;
        setBusy(false);
        return;
      }
      recordUserAskAnswer(ask.conversationId, userAskSecureRecord(ask, "declined", note));
    },
    [ask, busy, setError, t],
  );

  const phone = onPhone();
  const header = <UserAskHeader ask={ask} title={detail.purpose} detail={detail.detail} narrow={narrow} />;
  // A press is dispatched on release. Never put a live Send target under a pending lookup.
  const body = saved === undefined ? header : (
    <UserAskSecureInputBody header={header} detail={detail} relayed={ask.relayed === true} canRemember={here?.offered ?? true} saved={saved?.current() ? saved : null} busy={busy || dismissed} narrow={narrow} onAnswerFields={(fields, remember, note, used) => void send(fields, remember, note, used)} onDecline={(note) => void decline(note)} />
  );
  // On a phone a failed send floats over the card's top edge with × instead of adding a line under
  // the buttons, which pushed the card up past the top bar.
  return phone ? (
    <UserAskFrame dismissed={dismissed} label={detail.purpose} shrinks overlay={error ? <UserAskErrorBanner message={error} onDismiss={() => setError(null)} /> : null}>
      {body}
    </UserAskFrame>
  ) : (
    <UserAskFrame label={detail.purpose}>
      {body}
      {error ? <UserAskError>{error}</UserAskError> : null}
    </UserAskFrame>
  );
}