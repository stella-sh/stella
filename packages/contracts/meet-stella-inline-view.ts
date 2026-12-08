import { MEET_STELLA_GUIDE_TITLE } from "./welcome-message.js";

export const MEET_STELLA_INLINE_TITLE = MEET_STELLA_GUIDE_TITLE;

export const MEET_STELLA_INLINE_TABS = ["errands", "shopping", "work", "build"] as const;
export type MeetStellaInlineTab = (typeof MEET_STELLA_INLINE_TABS)[number];
export type MeetStellaInlineStrings = Record<MeetStellaInlineTab, { label: string; ask: string; reply: string; result: string }>;

/** The Meet Stella guide's four errands, small enough to sit inside the welcome bubble, in the person's language. */
export const meetStellaInlineViewSource = (strings: MeetStellaInlineStrings): string =>
  SOURCE.replace("__STRINGS__", () => JSON.stringify(strings));

const SOURCE = `import { Column, Icon, Pressable, Row, Stack, Text, createContext, useContext, useEffect, useMemo, useRef, useState, useTheme, useViewport } from "@stella/view";

type Tab = "errands" | "shopping" | "work" | "build";
const TABS: Tab[] = ["errands", "shopping", "work", "build"];
const L: Record<Tab, { label: string; ask: string; reply: string; result: string }> = __STRINGS__;
const ICON: Record<Tab, string> = { errands: "calendar", shopping: "circle-check", work: "file-spreadsheet", build: "layout-grid" };
const USER_BUBBLE = "#2871c9";
const USER_TEXT = "#f5faff";
const BEATS = [120, 900, 1700];

function usePalette() {
  const { dark } = useTheme();
  return useMemo(
    () =>
      dark
        ? { dark, surface: "#262629", card: "#323236", line: "#404046", bubble: "#3c3c40", track: "#2a2a2d", segment: "#4d4d53", ink: "#f5f5f7", body: "#bdbdc5", muted: "#9d9da6", accent: "#5ea3f2" }
        : { dark, surface: "#f5f5f7", card: "#ffffff", line: "#e3e3e8", bubble: "#e8e8ed", track: "#f0f0f3", segment: "#ffffff", ink: "#111113", body: "#47474e", muted: "#6a6a72", accent: "#2871c9" },
    [dark],
  );
}
type Palette = ReturnType<typeof usePalette>;

// Layers that only hold the stage's size don't animate.
const Live = createContext(true);

function Demo({ tab, stage, p }: { tab: Tab; stage: number; p: Palette }) {
  const live = useContext(Live);
  const s = live ? stage : BEATS.length;
  const c = L[tab];
  return (
    <Column width="full" gap={8}>
      {s >= 1 ? (
      <Row width="full" justify="end" enter={live ? "pop" : undefined}>
        <Column maxWidth="86%" padding={[7, 12]} radius={16} background={USER_BUBBLE}>
          <Text size={13.5} color={USER_TEXT}>{c.ask}</Text>
        </Column>
      </Row>
      ) : null}
      {s >= 2 ? (
      <Row width="full" justify="start" enter={live ? "rise" : undefined}>
        <Column maxWidth="90%" padding={[7, 12]} radius={16} background={p.bubble}>
          <Text size={13.5} color={p.ink}>{c.reply}</Text>
        </Column>
      </Row>
      ) : null}
      {s >= 3 ? (
      <Row width="full" gap={8} align="center" padding={[8, 12]} radius={12} background={p.card} border={p.line} enter={live ? "rise" : undefined}>
        <Icon name={ICON[tab]} size={15} color={p.accent} />
        <Text size={13} weight={500} color={p.body} grow minWidth={0}>{c.result}</Text>
      </Row>
      ) : null}
    </Column>
  );
}

export default function MeetStellaInline() {
  const p = usePalette();
  const { width } = useViewport();
  const narrow = width > 0 && width < 420;
  const [tab, setTab] = useState<Tab>("errands");
  const [stage, setStage] = useState(0);
  const timers = useRef<number[]>([]);
  const play = (next: Tab) => {
    for (const id of timers.current) clearTimeout(id);
    timers.current = [];
    setTab(next);
    setStage(0);
    BEATS.forEach((ms, i) => timers.current.push(setTimeout(() => setStage(i + 1), ms)));
  };
  useEffect(() => {
    play("errands");
    return () => {
      for (const id of timers.current) clearTimeout(id);
    };
  }, []);
  return (
    <Column width="full" gap={10}>
      <Row width={narrow ? "full" : undefined} padding={3} gap={2} radius={11} background={p.track}>
        {TABS.map((t) => {
          const on = t === tab;
          return (
            <Pressable key={t} grow={narrow} padding={[5, narrow ? 6 : 12]} radius={8} align="center" justify="center" animate background={on ? p.segment : undefined} hoverBackground={on ? p.segment : p.track} shadow={on && !p.dark ? "sm" : undefined} label={L[t].label} onPress={() => play(t)}>
              <Text size={13} weight={on ? 600 : 500} color={on ? p.ink : p.muted} lines={1}>{L[t].label}</Text>
            </Pressable>
          );
        })}
      </Row>
      <Column width="full" padding={narrow ? 10 : 12} radius={16} background={p.surface}>
        <Stack width="full">
          <Row width="full" align="start" hidden>
            <Live.Provider value={false}>
              {TABS.map((t) => (
                <Column key={t} width="full" minWidth="full" shrink={0}>
                  <Demo tab={t} stage={BEATS.length} p={p} />
                </Column>
              ))}
            </Live.Provider>
          </Row>
          <Column key={tab} width="full">
            <Demo tab={tab} stage={stage} p={p} />
          </Column>
        </Stack>
      </Column>
    </Column>
  );
}
`;