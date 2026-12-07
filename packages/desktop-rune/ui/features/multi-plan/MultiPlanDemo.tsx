import { memo, useEffect, useMemo, useState } from "react";
import {
  COMPOSER_ENGINE_MENTION_OPTIONS,
  filterComposerModelMentionOptions,
  resolveCurrentModelMentionValue,
  type ComposerModelMentionOption,
} from "@/app/chat/ComposerModelMentionMenu";
import { readRecentModels } from "@/global/settings/lib/recent-models";
import { useLocalModelPreferences } from "@/features/chat/connect-plan/use-connect-plan-pill";
import type { ConnectedPlans, PlanId } from "@/features/chat/connect-plan/connected-plans";
import { useLocale, useT } from "@/shared/i18n";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";
import { prefersReducedMotion } from "@/shared/lib/device-perf";
import { Segmented } from "../../kit";
import { Surface } from "../../looks/seams";
import { radius, useTokens } from "../../theme";
import { bubblePopLoop } from "../../chat/bubble-pop";
import { useChatSurfaceLook } from "../../chat/chat-text";
import { useMentionMarks } from "../../chat/Composer";
import { ComposerAddButton, ComposerMicButton, ComposerSubmitButton } from "../../chat/ComposerPrimitives";
import { ComposerShell } from "../../chat/ComposerShell";
import { MentionOptionRow, mentionMenuFrame } from "../../chat/ComposerModelMentionMenu";
import { UserMessageBody } from "../../chat/UserMessageBody";

export type DemoWay = "ask" | "mention";

const STAGE_H = 272;
const STAGE_PAD = 12;
const SHELL_H = 46;
// The @ menu opens over the composer's text, as in the chat (+ button, its gap and the field's inset).
const MENU_LEFT = STAGE_PAD + 1 + 8 + 36 + 8 - 4;
const TYPE_MS = 26;
const USER_POP_ORIGIN: [number, number] = [1, 1];
const NOOP = () => undefined;

// The plain-chat ask names each connected plan's top model, in the order people usually reach for them.
const ASK_ORDER: readonly PlanId[] = ["claude", "gemini", "chatgpt"];
// The @ menu picks a connected plan's entry, other than the one already in use where there's a choice.
const MENTION_ORDER: readonly { plan: PlanId; value: ComposerModelMentionOption["value"] }[] = [
  { plan: "chatgpt", value: "chatgpt" },
  { plan: "gemini", value: "antigravity" },
  { plan: "claude", value: "claude-code" },
];

type Frame = { text: string; menu: boolean; active: number; sent: string | null; sentAt: number };
const EMPTY: Frame = { text: "", menu: false, active: 0, sent: null, sentAt: 0 };

function useReducedMotion() {
  const { reduceMotion } = useInterfacePreferences();
  return reduceMotion === "on" || (reduceMotion === "system" && prefersReducedMotion());
}

function useAskText(plans: ConnectedPlans) {
  const t = useT();
  const locale = useLocale();
  return useMemo(() => {
    const clauses = ASK_ORDER.filter((plan) => plans[plan]).map((plan) => t(`global.multiPlanTip.demo.${plan}`));
    let list: string;
    try {
      list = new Intl.ListFormat(locale, { type: "conjunction" }).format(clauses);
    } catch {
      list = clauses.join(", ");
    }
    return t("global.multiPlanTip.demo.ask", { list });
  }, [locale, plans, t]);
}

function useMentionChoice(plans: ConnectedPlans) {
  const preferences = useLocalModelPreferences(true);
  const current = resolveCurrentModelMentionValue(preferences.value);
  return useMemo(() => {
    const options = filterComposerModelMentionOptions(COMPOSER_ENGINE_MENTION_OPTIONS, "", { currentValue: current, recentValues: readRecentModels() });
    const connected = MENTION_ORDER.filter((entry) => plans[entry.plan]);
    const pick = connected.find((entry) => entry.value !== current) ?? connected[0] ?? MENTION_ORDER[0]!;
    const index = Math.max(0, options.findIndex((option) => option.value === pick.value));
    return { options, index, value: options[index]?.value ?? pick.value };
  }, [current, plans]);
}

/**
 * The two ways to use several AIs at once, played in Stella's own composer, @ menu and chat bubble: asking for each
 * model by name in plain words, and picking one from the @ menu. Nothing autoplays under reduced motion: each way rests
 * on its last frame and the tabs switch between them.
 */
export const MultiPlanDemo = memo(function MultiPlanDemo({ plans }: { plans: ConnectedPlans }) {
  const t = useT();
  const tokens = useTokens();
  const surface = useChatSurfaceLook();
  const reduced = useReducedMotion();
  const askText = useAskText(plans);
  const mention = useMentionChoice(plans);
  const task = t("global.multiPlanTip.demo.mentionTask");
  const [way, setWay] = useState<DemoWay>("ask");
  const [run, setRun] = useState(0);
  const [frame, setFrame] = useState<Frame>(EMPTY);
  const marks = useMentionMarks(frame.text, tokens);

  useEffect(() => {
    const inserted = `@${mention.value} `;
    if (reduced) {
      setFrame(
        way === "ask"
          ? { ...EMPTY, sent: askText, sentAt: run }
          : { ...EMPTY, text: "@", menu: true, active: mention.index },
      );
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
    const put = (patch: Partial<Frame>) => {
      if (live) setFrame((prev) => ({ ...prev, ...patch }));
    };
    const type = async (base: string, add: string) => {
      for (let i = 1; i <= add.length && live; i += 1) {
        put({ text: base + add.slice(0, i) });
        const ch = add[i - 1];
        await wait(ch === " " || ch === "," ? TYPE_MS * 2.2 : TYPE_MS);
      }
    };
    void (async () => {
      put(EMPTY);
      await wait(650);
      if (way === "ask") {
        await type("", askText);
        await wait(550);
        put({ text: "", sent: askText, sentAt: performance.now() });
        await wait(2800);
      } else {
        await type("", "@");
        put({ menu: true, active: 0 });
        await wait(800);
        for (let i = 1; i <= mention.index && live; i += 1) {
          put({ active: i });
          await wait(300);
        }
        await wait(450);
        put({ menu: false, text: inserted });
        await wait(350);
        await type(inserted, task);
        await wait(550);
        put({ text: "", sent: inserted + task, sentAt: performance.now() });
        await wait(2800);
      }
      if (live) setWay((prev) => (prev === "ask" ? "mention" : "ask"));
    })();
    return () => {
      live = false;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [askText, mention.index, mention.value, reduced, run, task, way]);

  const frameLook = mentionMenuFrame(tokens);
  const choose = (next: DemoWay) => {
    setWay(next);
    setRun((n) => n + 1);
  };

  return (
    <col w="full" gap={12} align="center">
      <Segmented
        id="multi-plan-tip-ways"
        role="tablist"
        size="sm"
        label={t("global.multiPlanTip.title")}
        value={way}
        onValueChange={choose}
        items={[
          { value: "ask", label: t("global.multiPlanTip.ways.ask") },
          { value: "mention", label: t("global.multiPlanTip.ways.mention") },
        ]}
      />
      <col
        id="multi-plan-tip-demo"
        role="img"
        label={way === "ask" ? askText : `@${mention.value} ${task}`}
        w="full"
        h={STAGE_H}
        radius={radius["2xl"]}
        clip={radius["2xl"]}
        fill={tokens.c.background}
        border={tokens.c.borderWeak}
        justify="end"
        px={STAGE_PAD}
        pb={STAGE_PAD}
        inert
      >
        <col w="full" grow={1} minH={0} justify="end" pb={14}>
          {frame.sent ? (
            <row key={frame.sentAt} w="full" justify="end">
              <Surface slot="bubble.user" as="col"
                maxW={surface.user.maxW}
                minW={0}
                py={surface.user.py}
                px={surface.user.px}
                radius={surface.user.radius}
                fill={tokens.c.chatUserBubbleFill}
                origin={USER_POP_ORIGIN}
                {...(reduced ? {} : { loop: bubblePopLoop(0, USER_POP_ORIGIN, false) })}
              >
                <UserMessageBody text={frame.sent} standIn />
              </Surface>
            </row>
          ) : null}
        </col>
        <ComposerShell
          bare
          inputId="multi-plan-tip-demo-input"
          value={frame.text}
          onChange={NOOP}
          onSubmit={NOOP}
          placeholder={t("app.chat.composer.placeholder.default")}
          disabled
          canSubmit={frame.text.length > 0}
          marks={marks}
          leading={<ComposerAddButton onPress={NOOP} />}
          trailing={
            <row align="center" gap={8}>
              <ComposerMicButton onPress={NOOP} />
              <ComposerSubmitButton disabled={frame.text.length === 0} onPress={NOOP} />
            </row>
          }
        />
        {frame.menu ? (
          <Surface slot="menu" as="col" absolute={{ left: MENU_LEFT, bottom: STAGE_PAD + SHELL_H + 2 }} {...frameLook}>
            <col w="full" align="stretch">
              {mention.options.map((option, index) => (
                <MentionOptionRow key={option.value} option={option} index={index} active={index === frame.active} />
              ))}
            </col>
          </Surface>
        ) : null}
      </col>
    </col>
  );
});