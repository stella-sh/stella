import { useEffect, useRef, useState, type ReactNode } from "react";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { useT } from "@/shared/i18n";
import { isActivity } from "./typing";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";
import { prefersReducedMotion } from "@/shared/lib/device-perf";
import { Surface } from "../../looks/seams";
import { APP_TRACKING, fontSize, radius, useTokens } from "../../theme";
import { bubblePopLoop } from "../../chat/bubble-pop";
import { ChatTextColor, CHAT_TEXT_LOOK, useChatSurfaceLook } from "../../chat/chat-text";
import { useMentionMarks } from "../../chat/Composer";
import { ComposerAddButton, ComposerMicButton, ComposerSubmitButton } from "../../chat/ComposerPrimitives";
import { ComposerShell } from "../../chat/ComposerShell";
import { UserMessageBody } from "../../chat/UserMessageBody";

export const STAGE_PAD = 12;
const TYPE_MS = 26;
const LINE = fontSize.md * 1.5;
// The expanded composer's text inset (shell border + field padding), and everything beside the text in the pill
// (+, mic and send with their gaps and the field's own padding), as the chat composer lays them out.
const WIDE_INSET = 2 + 32;
const PILL_INSET = 162;
const USER_POP_ORIGIN: [number, number] = [1, 1];
const NOOP = () => undefined;

export function useReducedMotion() {
  const { reduceMotion } = useInterfacePreferences();
  return reduceMotion === "on" || (reduceMotion === "system" && prefersReducedMotion());
}

export type DemoScript = {
  wait: (ms: number) => Promise<void>;
  live: () => boolean;
  /** Types `add` after `base` a character at a time, the way a person does. */
  type: (base: string, add: string, put: (text: string) => void) => Promise<void>;
};

/**
 * Plays `run` each time `key` changes (a new scene, or the same one again); under reduced motion it calls `rest`
 * instead, so the demo shows its still last frame. Leaving or changing scene stops every pending step.
 */
const DEMO_IDLE_REST_MS = 20_000;

export function useDemoLoop(key: string, reduced: boolean, run: (script: DemoScript) => Promise<void>, rest: () => void) {
  const windowVisible = useDocumentVisible();
  const windowFocused = useWindowFocus();
  const [idle, setIdle] = useState(false);

  // Stop autoplaying after 20s with no user input (matching Rune's idle loop landing) so an open tip dialog
  // never keeps committing React updates forever when the user steps away.
  useEffect(() => {
    if (reduced || !windowVisible || !windowFocused) {
      setIdle(false);
      return;
    }
    setIdle(false);
    let timer = setTimeout(() => setIdle(true), DEMO_IDLE_REST_MS);
    const bump = () => {
      clearTimeout(timer);
      setIdle(false);
      timer = setTimeout(() => setIdle(true), DEMO_IDLE_REST_MS);
    };
    const stopListening = globalThis.stella?.on?.("ev", (event) => {
      if (isActivity(event) || event.e === "scroll") bump();
    });
    return () => {
      clearTimeout(timer);
      stopListening?.();
    };
  }, [reduced, windowVisible, windowFocused]);

  const paused = reduced || !windowVisible || !windowFocused || idle;
  const runRef = useRef(run);
  const restRef = useRef(rest);
  runRef.current = run;
  restRef.current = rest;
  useEffect(() => {
    if (paused) {
      restRef.current();
      return;
    }
    let live = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          resolve();
        }, ms);
        timers.add(timer);
      });
    const type = async (base: string, add: string, put: (text: string) => void) => {
      for (let i = 1; i <= add.length && live; i += 1) {
        put(base + add.slice(0, i));
        const ch = add[i - 1];
        await wait(ch === " " || ch === "," ? TYPE_MS * 2.2 : TYPE_MS);
      }
    };
    void runRef.current({ wait, live: () => live, type });
    return () => {
      live = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [key, paused]);
}

/** The demo's window onto a chat: the chat's background, content settling to the bottom over the composer. */
export function DemoStage({ id, label, h, children }: { id: string; label: string; h: number; children: ReactNode }) {
  const tokens = useTokens();
  return (
    <col id={id} role="img" label={label} w="full" h={h} radius={radius["2xl"]} clip={radius["2xl"]} fill={tokens.c.background} border={tokens.c.borderWeak} justify="end" px={STAGE_PAD} pb={STAGE_PAD} inert>
      {children}
    </col>
  );
}

/**
 * Stella's composer, holding one height through the whole demo: a pill when every text it will type fits on the pill's
 * line, otherwise expanded at the line count of the longest, so typing never makes it grow.
 */
export function DemoComposer({ id, text, texts, onHeight }: { id: string; text: string; texts: readonly string[]; onHeight?: (h: number) => void }) {
  const t = useT();
  const tokens = useTokens();
  const marks = useMentionMarks(text, tokens);
  const [w, setW] = useState(0);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const note = (key: string, h: number) => setSizes((prev) => (prev[key] === h ? prev : { ...prev, [key]: h }));
  const measured = w > 0 && texts.every((item, i) => sizes[`p${i}:${item}`] !== undefined && sizes[`w${i}:${item}`] !== undefined);
  const fitsPill = measured && texts.every((item, i) => sizes[`p${i}:${item}`]! <= LINE + 0.5);
  const wideLines = measured ? Math.max(2, ...texts.map((item, i) => Math.round(sizes[`w${i}:${item}`]! / LINE))) : 2;
  const measure = { size: fontSize.md, lineHeight: LINE, tracking: APP_TRACKING } as const;
  return (
    <box w="full" a11yHidden onSize={(r) => {
      setW((prev) => (Math.abs(prev - r.w) < 0.5 ? prev : r.w));
      onHeight?.(r.h);
    }}>
      {w > 0
        ? texts.map((item, i) => (
            <box key={`${i}:${item}`} absolute={{ left: 0, top: 0 }} hidden inert>
              <text {...measure} w={Math.max(1, w - PILL_INSET)} onSize={(r) => note(`p${i}:${item}`, r.h)}>
                {item}
              </text>
              <text {...measure} w={Math.max(1, w - WIDE_INSET)} onSize={(r) => note(`w${i}:${item}`, r.h)}>
                {item}
              </text>
            </box>
          ))
        : null}
      <ComposerShell
        bare
        {...(fitsPill ? {} : { lines: wideLines })}
        inputId={id}
        value={text}
        onChange={NOOP}
        onSubmit={NOOP}
        placeholder={t("app.chat.composer.placeholder.default")}
        disabled
        canSubmit={text.length > 0}
        marks={marks}
        leading={<ComposerAddButton onPress={NOOP} />}
        trailing={
          <row align="center" gap={8}>
            <ComposerMicButton onPress={NOOP} />
            <ComposerSubmitButton disabled={text.length === 0} onPress={NOOP} />
          </row>
        }
      />
    </box>
  );
}

/** A sent message, as the chat draws it (and pops it in). */
export function DemoUserBubble({ text, reduced }: { text: string; reduced: boolean }) {
  const tokens = useTokens();
  const surface = useChatSurfaceLook();
  // Made once per bubble, so later frames of the demo don't restart its pop.
  const [pop] = useState(() => bubblePopLoop(0, USER_POP_ORIGIN, false));
  return (
    <row w="full" justify="end" exit="none">
      <Surface slot="bubble.user" as="col"
        maxW={surface.user.maxW}
        minW={0}
        py={surface.user.py}
        px={surface.user.px}
        radius={surface.user.radius}
        fill={tokens.c.chatUserBubbleFill}
        origin={USER_POP_ORIGIN}
        {...(reduced ? {} : { loop: pop })}
      >
        <UserMessageBody text={text} standIn />
      </Surface>
    </row>
  );
}

/** Stella's reply bubble, as the chat draws it. */
export function DemoAssistantBubble({ children }: { children: ReactNode }) {
  const tokens = useTokens();
  const surface = useChatSurfaceLook();
  return (
    <row w="full" justify="start" exit="none">
      <Surface slot="bubble.assistant" as="col" maxW={surface.assistant.maxW} minW={0} py={surface.assistant.py} px={surface.assistant.px} radius={surface.assistant.radius} fill={tokens.c.chatAssistantBubbleFillTop} gradient={tokens.gradient.assistantBubble}>
        <ChatTextColor.Provider value={tokens.c.chatAssistantBubbleText}>{children}</ChatTextColor.Provider>
      </Surface>
    </row>
  );
}

export const demoReplyText = (tokens: ReturnType<typeof useTokens>) => ({ ...CHAT_TEXT_LOOK, color: tokens.c.chatAssistantBubbleText });