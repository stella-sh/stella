import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LiveState } from "@stella/contracts/desktop/live-control";
import { createDecisionGate } from "@/features/live-control/decision-gate";
import { LiveVoice } from "@/features/live-control/live-voice";
import { turnQuestions, turnState, turnVerdict } from "@/features/live-control/turn-question";
import { useLiveControl } from "@/features/live-control/use-live-control";
import { viewAtom } from "@/platform/view-state/view-state";
import { useT } from "@/shared/i18n";
import type { StellaCharacterState } from "@/ui/stella-character/rig-model";
import { Icon, Icons, withStroke, type IconData } from "../../kit";
import { StellaCharacter } from "../../kit/StellaCharacter";
import { fontSize, radius } from "../../theme";
import { systemFontFamily } from "../../theme/system-font";
import { useAuxWindow } from "../aux-window";
import { rune } from "../../chat/engine";
import { LIVE } from "./live-look";

const ORB = 60;
const TOP = 14;
const EDGE = 92;
const PANEL_W = 392;
const PILL_H = 30;
const FIELD_H = 46;
const GAP = 8;
const FIELD_ID = "live-control:field";
const SPRING = { dur: 0.34, bounce: 0.18 } as const;
const QUICK = { dur: 0.2, bounce: 0 } as const;

type Slot = "left" | "middle" | "right";
const slotAtom = viewAtom<Slot>("liveControl.slot", "middle");
const slotX = (slot: Slot, width: number) => (slot === "left" ? EDGE : slot === "right" ? width - EDGE : width / 2);

const RoundButton = memo(function RoundButton({ icon, label, onPress, struck = false, size = 24 }: { icon: IconData; label: string; onPress: () => void; struck?: boolean; size?: number }) {
  return (
    <box role="button" label={label} title={label} titleSide="bottom" focusable w={size} h={size} center radius={size / 2} hoverFill={LIVE.hover} pressFill={LIVE.press} cursor="pointer" keys={["Enter", " "]} onKey={onPress} onPress={onPress}>
      <Icon icon={withStroke(icon, 1.9)} size={14} color={struck ? LIVE.weak : LIVE.text} />
      {struck ? <box absolute={{ left: size / 2 - 0.9, top: size / 2 - 8 }} w={1.8} h={16} radius={radius.full} fill={LIVE.text} rotate={-0.78} inert /> : null}
    </box>
  );
});

export function LiveOrbRoot() {
  const { api } = useAuxWindow();
  const live = useLiveControl(api?.liveControl);
  // Keeps the last picture up while the orb leaves.
  return <box w="full" h="full" clip={0}>{live ? <Orb key={live.session} live={live} /> : null}</box>;
}

function Orb({ live }: { live: LiveState }) {
  const t = useT();
  const { api, snapshot } = useAuxWindow();
  const control = api?.liveControl;
  const family = useMemo(() => systemFontFamily(), []);
  const width = snapshot.bounds.width;
  const [slot, setSlot] = useState<Slot>(() => slotAtom.get());
  const [drag, setDrag] = useState<number | null>(null);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [partial, setPartial] = useState("");
  const [draft, setDraft] = useState("");
  const [pillW, setPillW] = useState(PANEL_W);
  const [cardH, setCardH] = useState(0);
  const liveRef = useRef(live);
  liveRef.current = live;

  // ---- The microphone ----

  const events = useRef({ needsKey: "", failed: "" });
  events.current = { needsKey: t("app.chat.liveControl.micNeedsSetup"), failed: t("app.chat.liveControl.voiceFailed") };
  const judged = useRef<ReturnType<typeof createDecisionGate> | null>(null);
  const voice = useMemo(
    () =>
      new LiveVoice({
        onListening: (on) => {
          setListening(on);
          if (!on) setSpeaking(false);
        },
        onSpeech: () => {
          setSpeaking(true);
          control?.listening();
        },
        onPartial: (text) => {
          setPartial(text);
          if (text) control?.listening();
          else setSpeaking(false);
        },
        onSoon: (text, sure) => control?.anticipate(text, sure),
        onHeard: (text, startedAt, endedAt) => {
          if (liveRef.current.field) control?.set({ field: false });
          control?.hear({ text, source: "voice", startedAt, endedAt, stop: judged.current?.reading === "stop" });
        },
        onNeedsKey: () => {
          control?.set({ mic: false });
          control?.fail(events.current.needsKey);
        },
        onFailed: (message) => {
          control?.set({ mic: false });
          control?.fail(message || events.current.failed);
        },
        words: async () => ((await control?.canHear()) ? (pcm) => control!.words(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer) : null),
        context: () => ({ asked: liveRef.current.status === "asking", busy: liveRef.current.status === "acting" || liveRef.current.status === "thinking" }),
      }),
    [control],
  );
  // With a key to ask with, a decision model judges the words as they are said. Without one, pauses decide.
  useEffect(() => {
    let current = true;
    void control?.tracing().then((on) => {
      if (on) voice.trace = (what, detail) => control.trace({ at: Date.now(), what, ...detail });
    }, () => undefined);
    void control?.canJudge().then(
      (can) => {
        if (!current || !can) return;
        judged.current = createDecisionGate(
          async (question) => turnVerdict(await control.judge({ state: turnState(question), questions: turnQuestions })),
          () => ({ doing: liveRef.current.title, app: liveRef.current.app, reply: liveRef.current.reply?.text ?? null }),
          undefined,
          (what, detail) => voice.trace?.(what, detail),
        );
        voice.gate = judged.current;
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [control, voice]);
  const open = live.mic && !live.muted && !live.needsConsent && live.status !== "starting";
  useEffect(() => {
    if (open) voice.start();
    else voice.stop();
  }, [open, voice]);
  useEffect(() => () => voice.stop(), [voice]);

  // ---- The field ----

  useEffect(() => {
    if (!live.field) {
      control?.setTyping(false);
      return;
    }
    control?.setTyping(true);
    const timer = setTimeout(() => void rune().focus(FIELD_ID), 40);
    return () => clearTimeout(timer);
  }, [control, live.field]);
  const submit = useCallback(
    (value: string) => {
      const text = value.trim();
      if (!text) return;
      setDraft("");
      control?.hear({ text, source: "typed", endedAt: Date.now() });
    },
    [control],
  );
  const toggleField = useCallback(() => control?.set({ field: !liveRef.current.field }), [control]);
  const toggleMute = useCallback(() => {
    const { mic, muted } = liveRef.current;
    if (mic) control?.set({ muted: !muted });
    else control?.set({ mic: true, muted: false });
  }, [control]);
  const stop = useCallback(() => void control?.close().catch(() => undefined), [control]);

  // ---- Where it sits ----

  const x = drag ?? slotX(slot, width);
  useEffect(() => control?.setOrb(slotX(slot, width) / width), [control, slot, width]);
  const onDrag = useCallback(
    (e: { phase: string; dx: number }) => {
      const from = slotX(slotAtom.get(), width);
      const at = Math.min(width - EDGE, Math.max(EDGE, from + e.dx));
      if (e.phase !== "end" && e.phase !== "cancel") {
        if (Math.abs(e.dx) > 3) setDrag(at);
        return;
      }
      setDrag(null);
      if (Math.abs(e.dx) <= 3) return toggleField();
      const next: Slot = at < width / 3 ? "left" : at > (width * 2) / 3 ? "right" : "middle";
      slotAtom.set(next);
      setSlot(next);
    },
    [toggleField, width],
  );

  const muted = live.muted || !live.mic;
  const mark: StellaCharacterState = live.needsConsent
    ? "waking"
    : live.problem
      ? "confused"
      : drag !== null
        ? "happy"
        : speaking
          ? "listening"
          : live.status === "asking"
            ? "confused"
            : live.status === "acting"
              ? "working"
              : live.status === "thinking"
                ? "thinking"
                : "idle";
  const label = live.problem
    ? live.problem
    : partial
      ? partial
      : (live.title ??
        (live.status === "asking"
          ? t("app.chat.liveControl.pill.asking")
          : live.status === "thinking"
            ? t("app.chat.liveControl.pill.thinking")
            : live.muted
              ? t("app.chat.liveControl.pill.muted")
              : !live.mic
                ? t("app.chat.liveControl.pill.typing")
                : listening
                  ? t("app.chat.liveControl.pill.listening")
                  : t("app.chat.liveControl.pill.starting")));
  // Leans toward what it is working on.
  const lean = live.cursor ? Math.max(-0.16, Math.min(0.16, (live.cursor.x - snapshot.bounds.x - x) / 4200)) : 0;
  // A part that goes away under the pointer never says the pointer left, and the strip would go on taking presses meant for what is behind it.
  const under = useRef(new Set<string>());
  const hovers = useMemo(() => {
    const over = (part: string) => (inside: boolean) => {
      if (inside) under.current.add(part);
      else under.current.delete(part);
      control?.setInteractive(under.current.size > 0);
    };
    return { orb: over("orb"), card: over("card"), pill: over("pill"), field: over("field") };
  }, [control]);
  useEffect(() => {
    if (!live.needsConsent) hovers.card(false);
    else hovers.pill(false);
    if (!live.field || live.needsConsent) hovers.field(false);
  }, [hovers, live.needsConsent, live.field]);
  const align = slot === "left" && drag === null ? "start" : slot === "right" && drag === null ? "end" : "center";
  const panelLeft = align === "start" ? EDGE - ORB / 2 - 24 : align === "end" ? width - EDGE + ORB / 2 + 24 - PANEL_W : x - PANEL_W / 2;

  // Windows: which places are hers, so that only those take the mouse. While she is dragged, all of it.
  useEffect(() => {
    if (window.desktop?.platform !== "win32") return;
    const top = TOP + ORB + 4;
    const pillX = align === "start" ? panelLeft : align === "end" ? panelLeft + PANEL_W - pillW : panelLeft + (PANEL_W - pillW) / 2;
    control?.setHot(
      drag !== null
        ? [{ x: 0, y: 0, width, height: snapshot.bounds.height }]
        : [
            { x: x - ORB / 2, y: TOP, width: ORB, height: ORB },
            ...(live.needsConsent ? [{ x: panelLeft, y: top, width: PANEL_W, height: cardH }] : [{ x: pillX, y: top, width: pillW, height: PILL_H }]),
            ...(live.field && !live.needsConsent ? [{ x: panelLeft, y: top + PILL_H + GAP, width: PANEL_W, height: FIELD_H }] : []),
          ],
    );
  }, [control, align, panelLeft, x, width, drag, pillW, cardH, live.needsConsent, live.field, snapshot.bounds.height]);

  return (
    <>
      <box
        absolute={{ left: 0, top: TOP }}
        x={x - ORB / 2}
        w={ORB}
        h={ORB}
        center
        role="button"
        label={t("app.chat.liveControl.title")}
        focusable
        cursor={drag === null ? "pointer" : "grabbing"}
        scale={drag !== null ? 0.94 : speaking ? 1.1 : 1}
        rotate={lean}
        motion={drag === null ? SPRING : undefined}
        enter={{ opacity: 0, scale: 0.4, y: -18, dur: 0.42, bounce: 0.3 }}
        exit={{ opacity: 0, scale: 0.5, y: -14, dur: 0.24, bounce: 0 }}
        onHover={hovers.orb}
        onDrag={onDrag}
      >
        <StellaCharacter size={ORB} state={mark} shape="star" ink="aurora" eyeColor={LIVE.text} />
      </box>
      <col absolute={{ left: 0, top: TOP + ORB + 4 }} x={panelLeft} w={PANEL_W} align={align} gap={GAP} motion={drag === null ? SPRING : undefined} exit={{ opacity: 0, y: -8, dur: 0.18, bounce: 0 }}>
        {live.needsConsent ? (
          <Consent family={family} logging={live.logging} onLogging={(on) => control?.set({ logging: on })} onHover={hovers.card} onHeight={setCardH} onAccept={() => control?.accept()} onDecline={stop} />
        ) : (
          <>
            <row
              id="live-control:pill"
              h={PILL_H}
              align="center"
              gap={2}
              pl={13}
              pr={3}
              maxW={PANEL_W}
              radius={radius.full}
              fill={LIVE.surface}
              border={LIVE.line}
              shadows={LIVE.shadow}
              layout={0.18}
              role="group"
              label={label}
              enter={{ opacity: 0, y: -8, dur: 0.26, bounce: 0 }}
              onHover={hovers.pill}
              onSize={(size) => setPillW(size.w)}
            >
              <text family={family} size={fontSize.base} weight={live.title && !partial ? 600 : 500} lineHeight={18} color={live.problem ? LIVE.problem : partial || !live.title ? LIVE.weak : LIVE.text} nowrap truncate={partial ? "head" : true} maxW={306} mr={5} onPress={toggleField}>
                {label}
              </text>
              <RoundButton icon={Icons.stella.Mic} struck={muted} label={t(muted ? "app.chat.liveControl.unmute" : "app.chat.liveControl.mute")} onPress={toggleMute} />
              <box role="button" label={t("app.chat.liveControl.stop")} title={t("app.chat.liveControl.stop")} titleSide="bottom" focusable w={24} h={24} center radius={radius.full} hoverFill={LIVE.hover} pressFill={LIVE.press} cursor="pointer" keys={["Enter", " "]} onKey={stop} onPress={stop}>
                <box w={9} h={9} radius={radius.xs} fill={LIVE.text} />
              </box>
            </row>
            {live.field ? (
              <row
                w={PANEL_W}
                h={FIELD_H}
                align="center"
                gap={8}
                pl={18}
                pr={7}
                radius={radius.full}
                fill={LIVE.surface}
                border={LIVE.line}
                shadows={LIVE.shadow}
                origin={[0.5, 0]}
                enter={{ opacity: 0, y: -10, scale: 0.96, dur: 0.24, bounce: 0.12 }}
                exit={{ opacity: 0, y: -8, scale: 0.97, dur: 0.16, bounce: 0 }}
                onHover={hovers.field}
              >
                <input
                  id={FIELD_ID}
                  grow={1}
                  value={draft}
                  placeholder={t(muted ? "app.chat.liveControl.typePlaceholder" : "app.chat.liveControl.placeholder")}
                  placeholderColor={LIVE.weak}
                  label={t("app.chat.liveControl.directionLabel")}
                  family={family}
                  size={fontSize.lg}
                  lineHeight={22}
                  color={LIVE.text}
                  caretColor={LIVE.text}
                  onInput={setDraft}
                  onSubmit={submit}
                  keys={["Escape"]}
                  onKey={toggleField}
                />
                <box role="button" label={t("app.chat.liveControl.send")} focusable w={32} h={32} center radius={radius.full} fill={draft.trim() ? LIVE.text : LIVE.hover} motion={QUICK} cursor="pointer" keys={["Enter", " "]} onKey={() => submit(draft)} onPress={() => submit(draft)}>
                  <Icon icon={withStroke(Icons.stella.ArrowUp, 2.1)} size={16} color={draft.trim() ? LIVE.onText : LIVE.weak} />
                </box>
              </row>
            ) : null}
          </>
        )}
      </col>
    </>
  );
}

/** Only a test copy that keeps a log shows this, so it isn't translated. */
const LOG_LABEL = "Save what I say and how fast Stella answers to a log on this computer";

function LogSwitch({ family, on, onChange }: { family: string; on: boolean; onChange: (on: boolean) => void }) {
  const flip = () => onChange(!on);
  return (
    <row align="center" gap={14} role="switch" label={LOG_LABEL} focusable keys={["Enter", " "]} onKey={flip} onPress={flip} cursor="pointer">
      <text family={family} size={fontSize.md} lineHeight={20} color={LIVE.text} grow={1} shrink>{LOG_LABEL}</text>
      <box w={36} h={22} shrink={false} radius={radius.full} fill={on ? LIVE.blue : LIVE.press} motion={QUICK}>
        <box absolute={{ left: 2, top: 2 }} x={on ? 14 : 0} w={18} h={18} radius={radius.full} fill={LIVE.casing} motion={QUICK} />
      </box>
    </row>
  );
}

function Consent({ family, logging, onLogging, onHover, onHeight, onAccept, onDecline }: { family: string; logging: boolean | null; onLogging: (on: boolean) => void; onHover: (inside: boolean) => void; onHeight: (h: number) => void; onAccept: () => void; onDecline: () => void }) {
  const t = useT();
  return (
    <col w={PANEL_W} pad={18} gap={12} radius={radius["3xl"]} fill={LIVE.surface} border={LIVE.line} shadows={LIVE.shadow} enter={{ opacity: 0, y: -12, dur: 0.3, bounce: 0.1 }} role="dialog" label={t("app.chat.liveControl.title")} onHover={onHover} onSize={(size) => onHeight(size.h)}>
      <text family={family} size={fontSize.xl} weight={600} lineHeight={22} color={LIVE.text}>{t("app.chat.liveControl.title")}</text>
      <col gap={7}>
        {([window.desktop?.platform === "win32" ? "seesWindow" : "sees", "hears", "sends"] as const).map((line) => (
          <text key={line} family={family} size={fontSize.md} lineHeight={20} color={LIVE.text}>{t(`app.chat.liveControl.disclosure.${line}`)}</text>
        ))}
      </col>
      {logging === null ? null : <LogSwitch family={family} on={logging} onChange={onLogging} />}
      <row justify="end" gap={8} pt={4}>
        <box role="button" focusable h={32} px={14} center radius={radius.full} hoverFill={LIVE.hover} pressFill={LIVE.press} cursor="pointer" keys={["Enter", " "]} onKey={onDecline} onPress={onDecline}>
          <text family={family} size={fontSize.md} weight={500} lineHeight={18} color={LIVE.text}>{t("app.chat.liveControl.notNow")}</text>
        </box>
        <box role="button" focusable h={32} px={16} center radius={radius.full} fill={LIVE.text} cursor="pointer" keys={["Enter", " "]} onKey={onAccept} onPress={onAccept}>
          <text family={family} size={fontSize.md} weight={600} lineHeight={18} color={LIVE.onText}>{t("app.chat.liveControl.turnOn")}</text>
        </box>
      </row>
    </col>
  );
}