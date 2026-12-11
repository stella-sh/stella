import { memo, useMemo, useState } from "react";
import { ANTIGRAVITY_BASELINE_MODEL, ANTIGRAVITY_MODEL_IDS, antigravityModelBase, antigravityModelInUse } from "@stella/contracts/engine-model-catalog";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import {
  COMPOSER_ENGINE_MENTION_OPTIONS,
  filterComposerModelMentionOptions,
  resolveCurrentModelMentionValue,
  type ComposerModelMentionOption,
} from "@/app/chat/ComposerModelMentionMenu";
import { readRecentModels } from "@/global/settings/lib/recent-models";
import { useLocalModelPreferences } from "@/features/chat/connect-plan/use-connect-plan-pill";
import type { ConnectedPlans, PlanId } from "@/features/chat/connect-plan/connected-plans";
import { DemoComposer, DemoStage, DemoUserBubble, STAGE_PAD, useDemoLoop, useReducedMotion } from "@/features/tips/tip-demo";
import { useLocale, useT } from "@/shared/i18n";
import { Segmented } from "../../kit";
import { Surface } from "../../looks/seams";
import { useTokens } from "../../theme";
import { MentionOptionRow, mentionMenuFrame } from "../../chat/ComposerModelMentionMenu";

export type DemoWay = "ask" | "mention";

const STAGE_H = 308;
// The @ menu opens over the composer's text field, as in the chat.
const MENU_LEFT = STAGE_PAD + 1;

// The plain-chat ask names each connected plan's top model, in the order people usually reach for them.
const ASK_ORDER: readonly PlanId[] = ["claude", "gemini", "chatgpt"];
// The @ menu shows ChatGPT whenever it's connected, else the next connected plan.
const MENTION_ORDER: readonly { plan: PlanId; value: ComposerModelMentionOption["value"] }[] = [
  { plan: "chatgpt", value: "chatgpt" },
  { plan: "gemini", value: "antigravity" },
  { plan: "claude", value: "claude-code" },
];

type Frame = { text: string; menu: boolean; active: number; sent: string | null; sentAt: number };
const EMPTY: Frame = { text: "", menu: false, active: 0, sent: null, sentAt: 0 };

function useAskText(plans: ConnectedPlans) {
  const t = useT();
  const locale = useLocale();
  // A Google plan with only Gemini 4 Hydrogen (free, AI Plus) is shown asking for Hydrogen.
  const geminiModels = useAntigravity().status?.models;
  const hydrogenOnly = antigravityModelBase(antigravityModelInUse(ANTIGRAVITY_MODEL_IDS[0]!, geminiModels)) === ANTIGRAVITY_BASELINE_MODEL;
  return useMemo(() => {
    const clauses = ASK_ORDER.filter((plan) => plans[plan]).map((plan) =>
      plan === "gemini" && hydrogenOnly ? t("global.multiPlanTip.demo.geminiHydrogen") : t(`global.multiPlanTip.demo.${plan}`),
    );
    let list: string;
    try {
      list = new Intl.ListFormat(locale, { type: "conjunction" }).format(clauses);
    } catch {
      list = clauses.join(", ");
    }
    return t("global.multiPlanTip.demo.ask", { list });
  }, [hydrogenOnly, locale, plans, t]);
}

function useMentionChoice(plans: ConnectedPlans) {
  const preferences = useLocalModelPreferences(true);
  const current = resolveCurrentModelMentionValue(preferences.value);
  return useMemo(() => {
    const options = filterComposerModelMentionOptions(COMPOSER_ENGINE_MENTION_OPTIONS, "", { currentValue: current, recentValues: readRecentModels() });
    const connected = MENTION_ORDER.filter((entry) => plans[entry.plan]);
    const pick = connected[0] ?? MENTION_ORDER[0]!;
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
  const reduced = useReducedMotion();
  const askText = useAskText(plans);
  const mention = useMentionChoice(plans);
  const task = t("global.multiPlanTip.demo.mentionTask");
  const inserted = `@${mention.value} `;
  const mentionText = inserted + task;
  const [way, setWay] = useState<DemoWay>("ask");
  const [run, setRun] = useState(0);
  const [frame, setFrame] = useState<Frame>(EMPTY);
  const [shellH, setShellH] = useState(46);

  useDemoLoop(
    `${way}:${run}:${askText}:${mentionText}:${mention.index}`,
    reduced,
    async ({ wait, live, type }) => {
      const put = (patch: Partial<Frame>) => {
        if (live()) setFrame((prev) => ({ ...prev, ...patch }));
      };
      const typed = (text: string) => put({ text });
      put(EMPTY);
      await wait(650);
      if (way === "ask") {
        await type("", askText, typed);
        await wait(550);
        put({ text: "", sent: askText, sentAt: performance.now() });
        await wait(2800);
      } else {
        await type("", "@", typed);
        put({ menu: true, active: 0 });
        await wait(800);
        for (let i = 1; i <= mention.index && live(); i += 1) {
          put({ active: i });
          await wait(300);
        }
        await wait(450);
        put({ menu: false, text: inserted });
        await wait(350);
        await type(inserted, task, typed);
        await wait(550);
        put({ text: "", sent: mentionText, sentAt: performance.now() });
        await wait(2800);
      }
      if (live()) setWay((prev) => (prev === "ask" ? "mention" : "ask"));
    },
    () => setFrame(way === "ask" ? { ...EMPTY, sent: askText, sentAt: run } : { ...EMPTY, text: "@", menu: true, active: mention.index }),
  );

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
      <DemoStage id="multi-plan-tip-demo" label={way === "ask" ? askText : mentionText} h={STAGE_H}>
        <col w="full" grow={1} minH={0} justify="end" pb={14}>
          {frame.sent ? <DemoUserBubble key={frame.sentAt} text={frame.sent} reduced={reduced} /> : null}
        </col>
        <DemoComposer id="multi-plan-tip-demo-input" text={frame.text} texts={[askText, mentionText]} onHeight={setShellH} />
        {frame.menu ? (
          <Surface slot="menu" as="col" absolute={{ left: MENU_LEFT, bottom: STAGE_PAD + shellH + 6 }} {...frameLook}>
            <col w="full" align="stretch">
              {mention.options.map((option, index) => (
                <MentionOptionRow key={option.value} option={option} index={index} active={index === frame.active} />
              ))}
            </col>
          </Surface>
        ) : null}
      </DemoStage>
    </col>
  );
});