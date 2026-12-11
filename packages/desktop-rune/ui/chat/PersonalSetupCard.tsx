import { useCallback, useState, type ReactNode } from "react";
import type { ComposerNotice as ComposerNoticeRecord } from "@/features/chat/composer-notice-store";
import {
  PERSONAL_SETUP_ENGINE_LABEL,
  personalSetupDeck,
  type PersonalSetupEngine,
} from "@stella/contracts/personal-setup";
import {
  personalSetupAiHistory,
  runPersonalSetupItem,
  setPersonalSetupDeck,
  takePersonalSetupItem,
  updatePersonalSetupCard,
  usePersonalSetupCard,
} from "@/features/personal-setup/personal-setup";
import { sendStarter } from "@/features/welcome/send-starter";
import { useLocale, useT } from "@/shared/i18n";
import { LOOKS, lookEntry } from "../looks/registry";
import { startTryOn } from "../looks/store";
import {
  BrandIcon,
  Button,
  Icon,
  IconButton,
  Icons,
  type IconData,
} from "../kit";
import { useViewport } from "../kit/viewport";
import {
  APP_TRACKING,
  derive,
  fontSize,
  look,
  mixOklch,
  radius,
  useTokens,
} from "../theme";
import { ChooserFrame, NoticeText } from "./composer-notice-frame";

const K = "chat.personalSetup";
/** Memory lines shown before "Show all": the card stays short enough to sit above the composer. */
const MEMORY_SHOWN = 3;
const LANE = look(fontSize.xs, 600, { lh: 1.3 });
const FINE = look(fontSize.sm, 400, { lh: 1.4 });
const ROW_TITLE = look(fontSize.base, 600, { lh: 1.35 });

const BRAND: Record<PersonalSetupEngine, string> = {
  claude: "anthropic",
  chatgpt: "openai",
  gemini: "antigravity",
};

function useRowLook() {
  const t = useTokens();
  return derive(t, "personal-setup-rows", (k) => ({
    fill: mixOklch(k.c.foreground, 3, "transparent"),
    chip: mixOklch(k.c.foreground, 6, "transparent"),
  }));
}

function Lane({ title, children }: { title: string; children: ReactNode }) {
  const tokens = useTokens();
  return (
    <col w="full" gap={6} role="group" label={title}>
      <text {...LANE} tracking={APP_TRACKING} color={tokens.c.textWeaker}>
        {title}
      </text>
      {children}
    </col>
  );
}

/** One suggestion: an icon, what it is and why it's for them, and its one action. */
function SuggestionRow({
  id,
  icon,
  title,
  detail,
  action,
  done,
  onPress,
}: {
  id: string;
  icon: IconData;
  title: string;
  detail?: string;
  action: string;
  done: string | null;
  onPress: () => void;
}) {
  const tokens = useTokens();
  const l = useRowLook();
  return (
    <row
      id={id}
      w="full"
      minW={0}
      gap={10}
      py={7}
      pl={10}
      pr={6}
      align="center"
      radius={radius.lg}
      border={tokens.c.border}
      fill={l.fill}
    >
      <Icon icon={icon} size={16} color={tokens.c.textMuted} />
      <col grow={1} shrink minW={0}>
        <text {...ROW_TITLE} color={tokens.c.textStrong} maxLines={1} truncate>
          {title}
        </text>
        {detail ? (
          <text {...FINE} color={tokens.c.textWeak} maxLines={2} truncate>
            {detail}
          </text>
        ) : null}
      </col>
      {done ? (
        <text
          {...look(fontSize.sm, 500)}
          color={tokens.c.textMuted}
          nowrap
          pr={6}
        >
          {done}
        </text>
      ) : (
        <Button id={`${id}-go`} size="sm" variant="secondary" onPress={onPress}>
          {action}
        </Button>
      )}
    </row>
  );
}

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

export function PersonalSetupCard({
  notice,
  compact,
  onDismiss,
}: {
  notice: ComposerNoticeRecord;
  compact: boolean;
  onDismiss: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const tokens = useTokens();
  const l = useRowLook();
  const engine = notice.personalSetup!.engine;
  const ai = PERSONAL_SETUP_ENGINE_LABEL[engine];
  const { phase, used, voice } = usePersonalSetupCard();
  const [allLines, setAllLines] = useState(false);
  const setPhase = (next: typeof phase) =>
    updatePersonalSetupCard({ phase: next });
  const api = window.desktop?.personalSetup;
  const fine = { ...FINE, color: tokens.c.textWeak } as const;
  // The suggestions scroll inside the card once it would take more than about half the window.
  const bodyMaxH = useViewport((_, height) =>
    Math.max(compact ? 220 : 260, Math.round((height * 0.5) / 20) * 20),
  );

  const start = useCallback(async () => {
    if (!api) return;
    setPhase({ kind: "looking" });
    try {
      const found = await api.look();
      setPhase({ kind: "asking", found });
      const result = await api.suggest({
        engine,
        language: languageName(locale),
        lookIds: LOOKS.map((entry) => entry.id),
      });
      console.info(
        `[personal-setup] ${engine}: look ${found.ms} ms, ${ai} ${result.modelMs} ms, total ${result.totalMs} ms`,
      );
      setPersonalSetupDeck(personalSetupDeck(result));
      setPhase({ kind: "done", result, saved: result.saved });
    } catch (error) {
      console.warn("[personal-setup] failed", error);
      setPhase({ kind: "failed" });
    }
  }, [ai, api, engine, locale]);

  const close = useCallback(() => {
    if (phase.kind === "looking" || phase.kind === "asking") void api?.cancel();
    onDismiss();
  }, [api, onDismiss, phase.kind]);

  const use = (id: string) => {
    takePersonalSetupItem(id);
    updatePersonalSetupCard({ used: [...used, id] });
  };

  const header = (title: string, description?: string) => (
    <row w="full" align="center" gap={10} minW={0} pr={28}>
      <BrandIcon brand={BRAND[engine]} size={18} />
      <NoticeText title={title} description={description} />
    </row>
  );

  if (phase.kind === "invite" || phase.kind === "failed") {
    const failed = phase.kind === "failed";
    return (
      <ChooserFrame
        compact={compact}
        label={t(`${K}.title`, { ai })}
        dismiss={{ label: t("common.close"), onPress: close }}
      >
        {header(
          t(`${K}.title`, { ai }),
          failed
            ? t(`${K}.failed`, { ai })
            : t(personalSetupAiHistory() ? `${K}.bodyHistory` : `${K}.body`, {
                ai,
              }),
        )}
        <row w="full" align="center" justify="end" gap={6} minW={0}>
          <Button
            id="personal-setup-not-now"
            variant="ghost"
            size="sm"
            onPress={close}
          >
            {t("chat.ownAi.notNow")}
          </Button>
          <Button
            id="personal-setup-start"
            variant="primary"
            size="sm"
            onPress={() => void start()}
          >
            {failed ? t(`${K}.tryAgain`) : t(`${K}.start`, { ai })}
          </Button>
        </row>
      </ChooserFrame>
    );
  }

  if (phase.kind === "looking" || phase.kind === "asking") {
    const found = phase.kind === "asking" ? phase.found : null;
    const parts = found
      ? [
          ...(found.aiChats ? [t(`${K}.foundChats`)] : []),
          ...(found.projects ? [t(`${K}.foundProjects`)] : []),
          ...found.apps,
        ]
      : [];
    const foundLine = parts.length
      ? t(`${K}.found`, {
          list: new Intl.ListFormat(locale, { type: "conjunction" }).format(
            parts,
          ),
        })
      : null;
    return (
      <ChooserFrame
        compact={compact}
        label={t(`${K}.title`, { ai })}
        dismiss={{ label: t("common.close"), onPress: close }}
      >
        {header(t(`${K}.title`, { ai }))}
        <col w="full" gap={4} id="personal-setup-progress" role="status">
          {foundLine ? (
            <row gap={8} align="center" minW={0}>
              <Icon
                icon={Icons.stella.Check}
                size={14}
                color={tokens.c.textMuted}
              />
              <text {...fine} shrink minW={0} maxLines={2} truncate>
                {foundLine}
              </text>
            </row>
          ) : null}
          <row gap={8} align="center" minW={0}>
            <Icon
              icon={Icons.stella.LoaderCircle}
              size={14}
              color={tokens.c.textMuted}
              spin={0.8}
            />
            <text {...fine} shrink minW={0}>
              {found ? t(`${K}.asking`, { ai }) : t(`${K}.looking`)}
            </text>
          </row>
        </col>
      </ChooserFrame>
    );
  }

  const { result, saved } = phase;
  const lookChoice = result.look
    ? lookEntry(result.look.lookId as Parameters<typeof lookEntry>[0])
    : null;
  const send = (text: string) => sendStarter(text, "setup");
  const removeLine = async (line: string) => {
    const left =
      (await api?.removeLine({ line })) ??
      saved.filter((entry) => entry !== line);
    setPhase({
      kind: "done",
      result,
      saved: left.filter((entry) => saved.includes(entry)),
    });
  };
  const undoMemory = async () => {
    await api?.undo();
    setPhase({ kind: "done", result, saved: [] });
  };
  const pickVoice = async (next: "default" | "tailored") => {
    if (next === voice || !result.voice) return;
    updatePersonalSetupCard({ voice: next });
    await api
      ?.setVoice({ text: next === "tailored" ? result.voice.text : null })
      .catch(() => updatePersonalSetupCard({ voice }));
  };
  const nothing =
    !saved.length &&
    !result.apps.length &&
    !lookChoice &&
    !result.change &&
    !result.voice;

  return (
    <ChooserFrame
      compact={compact}
      label={t(`${K}.doneTitle`, { ai })}
      dismiss={{ label: t("common.close"), onPress: onDismiss }}
    >
      {header(
        t(`${K}.doneTitle`, { ai }),
        nothing ? t(`${K}.nothing`) : undefined,
      )}

      <col
        w="full"
        gap={10}
        scrollY
        maxH={bodyMaxH}
        minH={0}
        shrink
        id="personal-setup-body"
      >
        {saved.length ? (
          <Lane title={t(`${K}.knows`)}>
            <col w="full" gap={2} id="personal-setup-memory">
              {(allLines ? saved : saved.slice(0, MEMORY_SHOWN)).map((line) => (
                <row
                  key={line}
                  w="full"
                  gap={6}
                  align="center"
                  minW={0}
                  py={1}
                  pl={10}
                  pr={2}
                  radius={radius.md}
                  fill={l.fill}
                >
                  <text
                    {...FINE}
                    color={tokens.c.textBase}
                    grow={1}
                    shrink
                    minW={0}
                    maxLines={2}
                    truncate
                  >
                    {line}
                  </text>
                  <IconButton
                    icon={Icons.stella.X}
                    label={t(`${K}.forget`, { line })}
                    size="sm"
                    onPress={() => void removeLine(line)}
                  />
                </row>
              ))}
            </col>
            {!allLines && saved.length > MEMORY_SHOWN ? (
              <row>
                <Button
                  id="personal-setup-memory-all"
                  variant="ghost"
                  size="sm"
                  onPress={() => setAllLines(true)}
                >
                  {t(`${K}.showAll`, { count: saved.length })}
                </Button>
              </row>
            ) : null}
          </Lane>
        ) : null}

        {result.apps.length ? (
          <Lane title={t(`${K}.apps`)}>
            {result.apps.map((app, index) => {
              const id = `app-${index}`;
              return (
                <SuggestionRow
                  key={id}
                  id={`personal-setup-${id}`}
                  icon={Icons.stella.AppWindowMac}
                  title={app.title}
                  detail={app.why}
                  action={app.catalogId ? t(`${K}.open`) : t(`${K}.build`)}
                  done={
                    used.includes(id)
                      ? t(app.catalogId ? `${K}.opened` : `${K}.building`)
                      : null
                  }
                  onPress={() => {
                    use(id);
                    runPersonalSetupItem(app, send);
                  }}
                />
              );
            })}
          </Lane>
        ) : null}

        {lookChoice || result.change || result.voice ? (
          <Lane title={t(`${K}.stella`)}>
            {result.change ? (
              <SuggestionRow
                id="personal-setup-change"
                icon={Icons.stella.Sparkles}
                title={result.change.title}
                action={t(`${K}.tryThis`)}
                done={used.includes("change") ? t(`${K}.building`) : null}
                onPress={() => {
                  use("change");
                  send(result.change!.prompt);
                }}
              />
            ) : null}
            {lookChoice || result.voice ? (
              <row w="full" gap={8} wrap align="center" minW={0}>
                {lookChoice ? (
                  <Button
                    id="personal-setup-look"
                    size="sm"
                    variant="secondary"
                    leading={<Icon icon={Icons.stella.Palette} size={14} />}
                    onPress={() => void startTryOn(lookChoice.id)}
                  >
                    {t(`${K}.tryLook`, { look: t(lookChoice.nameKey) })}
                  </Button>
                ) : null}
                {result.voice ? (
                  <row
                    gap={4}
                    align="center"
                    role="radiogroup"
                    label={t(`${K}.voice`)}
                    minW={0}
                  >
                    {(["default", "tailored"] as const).map((option) => (
                      <Button
                        key={option}
                        id={`personal-setup-voice-${option}`}
                        size="sm"
                        variant={voice === option ? "secondary" : "ghost"}
                        leading={
                          voice === option ? (
                            <Icon icon={Icons.stella.Check} size={13} />
                          ) : undefined
                        }
                        onPress={() => void pickVoice(option)}
                      >
                        {option === "default"
                          ? t(`${K}.voiceDefault`)
                          : result.voice!.label}
                      </Button>
                    ))}
                  </row>
                ) : null}
              </row>
            ) : null}
          </Lane>
        ) : null}
      </col>

      <row w="full" align="center" justify="end" gap={6} minW={0}>
        {saved.length ? (
          <Button
            id="personal-setup-undo"
            variant="ghost"
            size="sm"
            onPress={() => void undoMemory()}
          >
            {t(`${K}.undo`)}
          </Button>
        ) : null}
        <Button
          id="personal-setup-done"
          variant="primary"
          size="sm"
          onPress={onDismiss}
        >
          {t(`${K}.done`)}
        </Button>
      </row>
    </ChooserFrame>
  );
}
