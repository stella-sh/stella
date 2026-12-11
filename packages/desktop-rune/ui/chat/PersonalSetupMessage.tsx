import { useEffect, useState, type ReactNode } from "react";
import {
  PERSONAL_SETUP_ENGINE_LABEL,
  type PersonalSetupEngine,
} from "@stella/contracts/personal-setup";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import {
  declinePersonalSetup,
  personalSetupAiHistory,
  personalSetupSteps,
  resumePersonalSetup,
  runPersonalSetupItem,
  startPersonalSetup,
  takePersonalSetupItem,
  updatePersonalSetupThread,
  usePersonalSetupThread,
  type PersonalSetupThread,
} from "@/features/personal-setup/personal-setup";
import { sendStarter } from "@/features/welcome/send-starter";
import { useLocale, useT } from "@/shared/i18n";
import { LOOKS, lookEntry } from "../looks/registry";
import { startTryOn } from "../looks/store";
import { BrandIcon, Button, Icon, IconButton, Icons } from "../kit";
import { font, fontSize, look, useTokens } from "../theme";
import { useChatSurfaceLook } from "./chat-text";

const K = "chat.personalSetup";
const HEADING = look(fontSize["2xl"], 650, {
  lh: 1.2,
  em: -0.02,
  family: font.display,
});
const NAME = look(fontSize.xl, 600, {
  lh: 1.3,
  em: -0.01,
  family: font.display,
});
const BODY = look(fontSize.lg, 400, { lh: 1.5 });
const SMALL = look(fontSize.base, 500, { lh: 1.4 });

const BRAND: Record<PersonalSetupEngine, string> = {
  claude: "anthropic",
  chatgpt: "openai",
  gemini: "antigravity",
};

const languageName = (locale: string): string => {
  try {
    return (
      new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ??
      "English"
    );
  } catch {
    return "English";
  }
};

/** A Stella message, roomier than a reply: one thing to read and one choice to make. */
function Bubble({
  id,
  step,
  fit,
  children,
}: {
  id: string;
  step?: string;
  fit?: boolean;
  children: ReactNode;
}) {
  const tokens = useTokens();
  const surface = useChatSurfaceLook();
  return (
    <row w="full">
      <col
        id={id}
        w={fit ? "fit" : "full"}
        maxW={560}
        minW={0}
        gap={14}
        px={22}
        py={20}
        radius={surface.assistant.radius}
        fill={tokens.c.chatAssistantBubbleFillTop}
        gradient={tokens.gradient.assistantBubble}
      >
        {/* Each step arrives on its own, so the person reads one thing, then the next. */}
        <col
          key={step ?? "only"}
          w="full"
          minW={0}
          gap={14}
          enter={{ opacity: 0, y: 8, dur: 0.24, bounce: 0 }}
        >
          {children}
        </col>
      </col>
    </row>
  );
}

function Byline({
  engine,
  text,
  trailing,
  busy,
}: {
  engine: PersonalSetupEngine;
  text: string;
  trailing?: string;
  busy?: boolean;
}) {
  const tokens = useTokens();
  return (
    <row w="full" gap={8} align="center" minW={0}>
      <BrandIcon brand={BRAND[engine]} size={16} />
      <text {...SMALL} color={tokens.c.textMuted} grow={1} shrink minW={0}>
        {text}
      </text>
      {busy ? (
        <Icon
          icon={Icons.stella.LoaderCircle}
          size={14}
          color={tokens.c.textMuted}
          spin={0.8}
        />
      ) : null}
      {trailing ? (
        <text {...SMALL} color={tokens.c.textMuted}>
          {trailing}
        </text>
      ) : null}
    </row>
  );
}

function Choice({
  id,
  go,
  skip,
  onGo,
  onSkip,
  busy,
}: {
  id: string;
  go: string;
  skip: string;
  onGo: () => void;
  onSkip: () => void;
  busy?: boolean;
}) {
  return (
    <row gap={8} align="center" wrap pt={4}>
      <Button
        id={`${id}-go`}
        variant="primary"
        size="lg"
        busy={busy}
        onPress={onGo}
      >
        {go}
      </Button>
      <Button
        id={`${id}-skip`}
        variant="ghost"
        size="lg"
        disabled={busy}
        onPress={onSkip}
      >
        {skip}
      </Button>
    </row>
  );
}

function Offer({ thread }: { thread: PersonalSetupThread }) {
  const t = useT();
  const tokens = useTokens();
  const locale = useLocale();
  const ai = PERSONAL_SETUP_ENGINE_LABEL[thread.engine];
  const start = () =>
    void startPersonalSetup({
      language: languageName(locale),
      lookIds: LOOKS.map((entry) => entry.id),
    });
  const looking = thread.phase === "looking";
  // A window opened (or reloaded) mid-pass picks up the answer from Stella's main process.
  useEffect(() => {
    if (looking) void resumePersonalSetup();
  }, [looking]);
  if (looking) {
    return (
      <Bubble id="personal-setup-offer">
        <Byline
          engine={thread.engine}
          text={t(`${K}.lookingTitle`, { ai })}
          busy
        />
        <text {...BODY} color={tokens.c.textBase}>
          {t(`${K}.lookingChat`, { ai })}
        </text>
      </Bubble>
    );
  }
  const failed = thread.phase === "failed";
  return (
    <Bubble id="personal-setup-offer">
      <Byline engine={thread.engine} text={t(`${K}.connected`, { ai })} />
      <text {...HEADING} color={tokens.c.textStrong}>
        {failed ? t(`${K}.failed`, { ai }) : t(`${K}.title`, { ai })}
      </text>
      {failed ? null : (
        <text {...BODY} color={tokens.c.textBase}>
          {t(personalSetupAiHistory() ? `${K}.bodyHistory` : `${K}.body`, {
            ai,
          })}
        </text>
      )}
      <Choice
        id="personal-setup-start"
        go={failed ? t(`${K}.tryAgain`) : t(`${K}.start`, { ai })}
        skip={t("chat.ownAi.notNow")}
        onGo={start}
        onSkip={declinePersonalSetup}
      />
    </Bubble>
  );
}

function Result({ thread }: { thread: PersonalSetupThread }) {
  const t = useT();
  const tokens = useTokens();
  const [busy, setBusy] = useState(false);
  const api = window.desktop?.personalSetup;
  const ai = PERSONAL_SETUP_ENGINE_LABEL[thread.engine];
  const result = thread.result;
  const steps = personalSetupSteps(thread);
  const index = Math.min(thread.step ?? 0, steps.length);
  const step = steps[index];

  if (thread.phase === "finished" || !result || !step) {
    return (
      <Bubble id="personal-setup-result" step="done" fit>
        <Byline engine={thread.engine} text={t(`${K}.allSet`, { ai })} />
      </Bubble>
    );
  }

  const advance = () =>
    updatePersonalSetupThread(
      index + 1 >= steps.length
        ? { phase: "finished", step: index + 1 }
        : { step: index + 1 },
    );
  const act = async (work: () => Promise<unknown> | void) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
      advance();
    }
  };
  const byline = (
    <Byline
      engine={thread.engine}
      text={t(`${K}.doneTitle`, { ai })}
      trailing={
        steps.length > 1
          ? t(`${K}.stepOf`, { n: index + 1, total: steps.length })
          : undefined
      }
    />
  );

  if (step === "knows") {
    const saved = thread.saved ?? result.saved;
    const forget = async (line: string) => {
      const left =
        (await api?.removeLine({ line })) ??
        saved.filter((entry) => entry !== line);
      const kept = saved.filter(
        (entry) => entry !== line && left.includes(entry),
      );
      updatePersonalSetupThread(
        kept.length
          ? { saved: kept }
          : {
              saved: kept,
              step: index + 1,
              ...(index + 1 >= steps.length
                ? { phase: "finished" as const }
                : {}),
            },
      );
    };
    return (
      <Bubble id="personal-setup-result" step={step ?? "done"}>
        {byline}
        <text {...HEADING} color={tokens.c.textStrong}>
          {t(`${K}.steps.knows`)}
        </text>
        <col w="full" gap={6} id="personal-setup-memory">
          {saved.map((line) => (
            <row key={line} w="full" gap={10} align="center" minW={0}>
              <text
                {...BODY}
                color={tokens.c.textBase}
                grow={1}
                shrink
                minW={0}
              >
                {line}
              </text>
              <IconButton
                icon={Icons.stella.X}
                label={t(`${K}.forget`, { line })}
                size="sm"
                onPress={() => void forget(line)}
              />
            </row>
          ))}
        </col>
        <Choice
          id="personal-setup-knows"
          go={t(`${K}.keep`)}
          skip={t(`${K}.forgetAll`)}
          busy={busy}
          onGo={advance}
          onSkip={() =>
            void act(async () => {
              await api?.undo();
              recordAnonymousCount({
                type: "personal_setup",
                step: "undone",
                ai: thread.engine,
              });
              updatePersonalSetupThread({ saved: [] });
            })
          }
        />
      </Bubble>
    );
  }

  if (step === "look" && result.look) {
    const entry = lookEntry(
      result.look.lookId as Parameters<typeof lookEntry>[0],
    );
    const name = entry ? t(entry.nameKey) : result.look.lookId;
    return (
      <Bubble id="personal-setup-result" step={step ?? "done"}>
        {byline}
        <text {...HEADING} color={tokens.c.textStrong}>
          {t(`${K}.steps.look`)}
        </text>
        <col gap={4} minW={0}>
          <text {...NAME} color={tokens.c.textStrong}>
            {name}
          </text>
          {result.look.why ? (
            <text {...BODY} color={tokens.c.textMuted}>
              {result.look.why}
            </text>
          ) : null}
        </col>
        <Choice
          id="personal-setup-look"
          go={t(`${K}.tryLook`, { look: name })}
          skip={t(`${K}.skip`)}
          busy={busy}
          onGo={() =>
            void act(() => (entry ? startTryOn(entry.id) : undefined))
          }
          onSkip={advance}
        />
      </Bubble>
    );
  }

  if (step === "voice" && result.voice) {
    const voice = result.voice;
    return (
      <Bubble id="personal-setup-result" step={step ?? "done"}>
        {byline}
        <text {...HEADING} color={tokens.c.textStrong}>
          {t(`${K}.steps.voice`)}
        </text>
        <col gap={4} minW={0}>
          <text {...NAME} color={tokens.c.textStrong}>
            {voice.label}
          </text>
          <text {...BODY} color={tokens.c.textMuted}>
            {voice.text}
          </text>
        </col>
        <Choice
          id="personal-setup-voice"
          go={t(`${K}.voiceUse`)}
          skip={t(`${K}.skip`)}
          busy={busy}
          onGo={() => void act(() => api?.setVoice({ text: voice.text }))}
          onSkip={advance}
        />
      </Bubble>
    );
  }

  const app = result.apps[0]!;
  return (
    <Bubble id="personal-setup-result" step={step ?? "done"}>
      {byline}
      <text {...HEADING} color={tokens.c.textStrong}>
        {t(`${K}.steps.app`)}
      </text>
      <col gap={4} minW={0}>
        <row gap={8} align="center" minW={0}>
          <Icon
            icon={Icons.stella.AppWindowMac}
            size={18}
            color={tokens.c.textMuted}
          />
          <text {...NAME} color={tokens.c.textStrong} shrink minW={0}>
            {app.title}
          </text>
        </row>
        <text {...BODY} color={tokens.c.textMuted}>
          {app.why}
        </text>
      </col>
      <Choice
        id="personal-setup-app"
        go={app.catalogId ? t(`${K}.openApp`) : t(`${K}.buildApp`)}
        skip={t(`${K}.skip`)}
        busy={busy}
        onGo={() => {
          takePersonalSetupItem("app-0");
          advance();
          runPersonalSetupItem(app, (text) => sendStarter(text, "setup"));
        }}
        onSkip={advance}
      />
    </Bubble>
  );
}

/** Stella's setup messages in the chat: the offer (then "taking a look"), and the result, one thing at a time. */
export function PersonalSetupMessage({ part }: { part: "offer" | "result" }) {
  const thread = usePersonalSetupThread();
  if (!thread) return null;
  return part === "offer" ? (
    <Offer thread={thread} />
  ) : (
    <Result thread={thread} />
  );
}
