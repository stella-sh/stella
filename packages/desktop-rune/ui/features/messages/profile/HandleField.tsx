import { useEffect, useRef, useState } from "react";
import { normalizeSocialHandle, isSocialHandle, SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { ButtonSpinner, Icon, Icons, TextField, withStroke } from "../../../kit";
import { fontSize, look, useTokens } from "../../../theme";
import { socialCall } from "../social-source";
import { socialErrorText } from "./social-errors";
import { handleText } from "../person-name";

const HINT = look(fontSize.sm, 400, { lh: 1.4 });
const CHECK_DELAY_MS = 450;

export type HandleCheck =
  | { state: "idle" | "checking" | "available" | "same" | "invalid" }
  | { state: "taken"; suggestion: string | null }
  | { state: "failed"; message: string };

const known = new Map<string, { available: boolean; suggestion?: string }>();

/** Asks whether a handle is free, after typing pauses; answers are kept since lookups are rate-limited. */
export function useHandleCheck(handle: string, current: string | null): HandleCheck {
  const t = useT();
  const [check, setCheck] = useState<HandleCheck>({ state: "idle" });
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    const value = normalizeSocialHandle(handle);
    if (!value) return setCheck({ state: "idle" });
    if (current && value === current) return setCheck({ state: "same" });
    if (!isSocialHandle(value)) return setCheck({ state: "invalid" });
    const cached = known.get(value);
    if (cached) return setCheck(cached.available ? { state: "available" } : { state: "taken", suggestion: cached.suggestion ?? null });
    setCheck({ state: "checking" });
    let live = true;
    const timer = setTimeout(() => {
      void socialCall("social.handleAvailable", { handle: value }).then(
        (answer) => {
          known.set(value, answer);
          if (live) setCheck(answer.available ? { state: "available" } : { state: "taken", suggestion: answer.suggestion ?? null });
        },
        (error: unknown) => live && setCheck({ state: "failed", message: socialErrorText(tRef.current, error, "profile") }),
      );
    }, CHECK_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [handle, current]);
  return check;
}

/** Marks a handle as taken after the server refused it, so the field says so without asking again. */
export function rememberHandleTaken(handle: string) {
  known.set(normalizeSocialHandle(handle), { available: false });
}

/** The @handle field: lowercase as you type, says whether it's free and offers a free one when not. */
export function HandleField({ id, value, onValueChange, check, autoFocus, onSubmit }: { id: string; value: string; onValueChange: (value: string) => void; check: HandleCheck; autoFocus?: boolean; onSubmit?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const trailing =
    check.state === "checking" ? (
      <ButtonSpinner size={14} color={tk.c.textWeak} />
    ) : check.state === "available" ? (
      <Icon icon={withStroke(Icons.stella.Check, 2.4)} size={15} color={tk.c.success} />
    ) : null;
  const error =
    check.state === "invalid"
      ? t("messages.profile.handle.invalid", { min: SOCIAL_LIMITS.handleMinChars, max: SOCIAL_LIMITS.handleMaxChars })
      : check.state === "taken"
        ? t("messages.profile.handle.taken", { handle: normalizeSocialHandle(value) })
        : check.state === "failed"
          ? check.message
          : undefined;
  return (
    <col w="full" gap={6}>
      <TextField
        id={id}
        value={value}
        label={t("messages.profile.handle.label")}
        placeholder={t("messages.profile.handle.placeholder")}
        autoFocus={autoFocus}
        maxLength={SOCIAL_LIMITS.handleMaxChars + 1}
        spellcheck={false}
        trailing={trailing}
        error={error}
        onSubmit={onSubmit}
        onValueChange={(next) => onValueChange(next.replace(/^@/u, "").toLowerCase().replace(/\s+/gu, "_"))}
      />
      {check.state === "taken" && check.suggestion ? (
        <row gap={4} align="center">
          <text {...HINT} color={tk.c.textWeak}>
            {t("messages.profile.handle.try")}
          </text>
          <text id={`${id}-suggestion`} role="button" focusable {...HINT} weight={600} color={tk.c.primary} hoverColor={tk.c.textStrong} onPress={() => onValueChange(check.suggestion!)}>
            {handleText(check.suggestion)}
          </text>
        </row>
      ) : null}
    </col>
  );
}