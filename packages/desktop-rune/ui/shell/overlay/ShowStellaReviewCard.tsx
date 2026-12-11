import { memo, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { ShowStellaReviewAction, ShowStellaReviewState } from "@stella/contracts/desktop/show-stella";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../../kit";
import { systemFontFamily } from "../../theme/system-font";
import { useAuxWindow } from "../aux-window";
import { radius, fixed, alpha, fontSize } from "../../theme";

const KEEP_AFTER_MS = 20_000;
const HOVER_HOLD_MAX_MS = 60_000;
const CARD_WIDTH = 360;
const CARD_TOP = 14;

const INK = fixed.recorder.ink;
const MUTED = fixed.recorder.muted;
const RED = fixed.recorder.red;
const CARD_SHADOWS = [
  { x: 0, y: 0, blur: 0, spread: 1, color: fixed.light(0.06) },
  { x: 0, y: 10, blur: 32, color: fixed.shade(0.28) },
];
const CARD_ENTER = { opacity: 0, y: -6, dur: 0.18, bounce: 0 } as const;

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export const ShowStellaReviewCard = memo(function ShowStellaReviewCard({ state, onHover }: { state: ShowStellaReviewState; onHover: (hovered: boolean) => void }) {
  const t = useT();
  const { api } = useAuxWindow();
  const family = useMemo(() => systemFontFamily(), []);
  const [note, setNote] = useState("");
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const answered = useRef(false);
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;
  const madeFocusable = useRef(false);
  const ready = state.status !== "preparing";
  const typing = focused || note.trim().length > 0;
  const readyAt = useRef<number | null>(null);
  if (ready && readyAt.current === null) readyAt.current = performance.now();

  const answer = (action: ShowStellaReviewAction) => {
    if (answered.current) return;
    answered.current = true;
    onHover(false);
    void api?.showStella?.review(action);
  };

  const keepCapture = useEffectEvent((captureId: string) => answer({ captureId, action: "keep" }));

  useEffect(() => {
    if (!ready || typing) return;
    const captureId = state.captureId;
    const wait = hovered ? Math.max(KEEP_AFTER_MS, (readyAt.current ?? performance.now()) + HOVER_HOLD_MAX_MS - performance.now()) : KEEP_AFTER_MS;
    const timer = setTimeout(() => keepCapture(captureId), wait);
    return () => clearTimeout(timer);
  }, [ready, typing, hovered, state.captureId]);

  useEffect(() => () => onHoverRef.current(false), []);

  const top = Math.max(state.display.y, 0) + CARD_TOP;
  const left = state.display.x + state.display.width / 2 - CARD_WIDTH / 2;
  const send = () => answer({ captureId: state.captureId, action: "send", note });
  const text = useMemo(() => ({ family, size: fontSize.sm, weight: 500, lineHeight: 12.5 * 1.3 }), [family]);
  const buttonText = useMemo(() => ({ family, size: fontSize.sm, weight: 600, lineHeight: 12.5 }), [family]);

  return (
    <col
      absolute={{ left, top }}
      w={CARD_WIDTH}
      gap={10}
      pad={10}
      radius={radius.xl}
      fill={alpha(fixed.recorder.panel, 0.96)}
      shadows={CARD_SHADOWS}
      enter={CARD_ENTER}
      onHover={(inside) => {
        setHovered((prev) => (prev === inside ? prev : inside));
        onHover(inside);
        if (inside && !madeFocusable.current) {
          madeFocusable.current = true;
          api?.showStella?.setReviewFocusable({ focusable: true });
        }
      }}
    >
      <row align="center" gap={10}>
        <box w={88} h={56} shrink={false} radius={radius.sm} clip={radius.sm} fill={fixed.light(0.06)}>
          {state.preview ? <image src={state.preview} w={88} h={56} fit="cover" label={t("app.chat.contextChips.showCapture.alt")} /> : null}
        </box>
        <col grow={1} minW={0} gap={3}>
          <row align="center" gap={6} minW={0}>
            <Icon icon={Icons.stella.Record} size={13} strokeWidth={1.75} color={RED} />
            <text {...text} weight={600} color={INK} nowrap truncate>
              {t("app.chat.contextChips.showCapture.title", { duration: clock(state.durationMs) })}
            </text>
          </row>
          {state.status === "preparing" ? (
            <text {...text} color={MUTED}>
              {t("app.chat.contextChips.showCapture.preparing")}
            </text>
          ) : null}
          {state.status === "failed" ? (
            <text {...text} color={MUTED}>
              {t("app.chat.contextChips.showCapture.failed")}
            </text>
          ) : null}
        </col>
        <box
          role="button"
          label={t("features.showStella.review.discard")}
          title={t("features.showStella.review.discard")}
          w={24}
          h={24}
          shrink={false}
          selfAlign="start"
          center
          radius={radius.sm}
          hoverFill={fixed.light(0.08)}
          hoverGroup
          cursor="pointer"
          onPress={() => answer({ captureId: state.captureId, action: "discard" })}
        >
          <Icon icon={Icons.stella.X} size={14} strokeWidth={2} color={MUTED} />
        </box>
      </row>
      <input
        value={note}
        placeholder={t("features.showStella.review.note")}
        placeholderColor={fixed.recorder.hint}
        {...text}
        color={INK}
        caretColor={INK}
        w="full"
        h={32}
        px={10 + 1}
        radius={radius.md}
        border={focused ? fixed.light(0.28) : fixed.light(0.12)}
        fill={fixed.light(0.04)}
        onInput={setNote}
        onFocus={(on) => setFocused(on)}
        onSubmit={send}
      />
      <row justify="end" gap={6}>
        <box role="button" h={28} px={12 + 1} center radius={radius.md} border={fixed.light(0.14)} hoverFill={fixed.light(0.06)} cursor="pointer" onPress={() => answer({ captureId: state.captureId, action: "open" })}>
          <text {...buttonText} color={INK}>
            {t("features.showStella.review.open")}
          </text>
        </box>
        <box
          role="button"
          h={28}
          px={12}
          gap={6}
          center
          radius={radius.md}
          fill={INK}
          hoverFill={fixed.white}
          disabled={state.status === "failed"}
          opacity={state.status === "failed" ? 0.4 : 1}
          cursor={state.status === "failed" ? "default" : "pointer"}
          onPress={state.status === "failed" ? undefined : send}
        >
          <text {...buttonText} color={fixed.recorder.panel}>
            {t("features.showStella.review.send")}
          </text>
          <Icon icon={Icons.stella.ArrowUp} size={13} strokeWidth={2.25} color={fixed.recorder.panel} />
        </box>
      </row>
    </col>
  );
});
