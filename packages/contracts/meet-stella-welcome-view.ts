import type { MeetStellaGuideKey } from "./meet-stella-guide-view.js";

export const MEET_STELLA_WELCOME_VIEW_PATH = "stella-guide/welcome-demos.view.tsx";

/** The welcome's inline demos: the guide's four errands on a fixed stage that plays them in turn, with the guide's strings. */
export const meetStellaWelcomeViewSource = (strings: Record<MeetStellaGuideKey, string>): string =>
  MEET_STELLA_WELCOME_VIEW_TEMPLATE.replace("__STRINGS__", () => JSON.stringify(strings));

const MEET_STELLA_WELCOME_VIEW_TEMPLATE: string = `import { Column, Divider, Icon, Pressable, Progress, Row, Stack, Text, createContext, useContext, useFrame, useMemo, useState, useTheme, useViewport, type BoxProps, type Child } from "@stella/view";

// The guide's words, in the person's language.
const S: Record<string, string> = __STRINGS__;

type Tab = "errands" | "shopping" | "work" | "build";
const TABS: Tab[] = ["errands", "shopping", "work", "build"];
const LABEL: Record<Tab, string> = { errands: S.errands, shopping: S.shopping, work: S.work, build: S.build };
// Each demo plays as a short film (ms from its start per stage), then rests before the next one.
const BEATS: Record<Tab, number[]> = {
  errands: [150, 950, 1800, 2600, 3300, 4000],
  shopping: [150, 950, 1900, 2700],
  work: [150, 950, 2000, 2800],
  build: [150, 950, 2000, 2800, 3500],
};
const REST = 4200;
const LENGTH: Record<Tab, number> = { errands: 0, shopping: 0, work: 0, build: 0 };
for (const t of TABS) LENGTH[t] = BEATS[t][BEATS[t].length - 1] + REST;
const ROUNDS = 2;
const USER_BUBBLE = "#2871c9";
const USER_TEXT = "#f5faff";

function usePalette() {
  const { dark } = useTheme();
  return useMemo(
    () =>
      dark
        ? { dark, surface: "#262629", card: "#323236", line: "#404046", bubble: "#3c3c40", track: "#3a3a3f", segment: "#4d4d53", rail: "#5a5a61", control: "#38383c", ink: "#f5f5f7", body: "#bdbdc5", muted: "#9d9da6", accent: "#5ea3f2" }
        : { dark, surface: "#f5f5f7", card: "#ffffff", line: "#e3e3e8", bubble: "#e8e8ed", track: "#dedee4", segment: "#ffffff", rail: "#cdcdd4", control: "#e8e8ed", ink: "#111113", body: "#47474e", muted: "#6a6a72", accent: "#2871c9" },
    [dark],
  );
}
type Palette = ReturnType<typeof usePalette>;
type Enter = "rise" | "pop" | undefined;

// Copies that only hold the stage's size are drawn finished and never pressed.
const Live = createContext(true);

function Tap({ onPress, hover, label, children, ...box }: BoxProps & { onPress?: () => void; hover?: string; label?: string; children: Child }) {
  const live = useContext(Live);
  if (!live || !onPress) return <Column {...box}>{children}</Column>;
  return (
    <Pressable {...box} onPress={onPress} hoverBackground={hover} label={label}>
      {children}
    </Pressable>
  );
}

function You({ text, enter }: { text: string; enter?: Enter }) {
  return (
    <Row width="full" justify="end" enter={enter}>
      <Column maxWidth="84%" padding={[8, 13]} radius={17} background={USER_BUBBLE}>
        <Text size={14} color={USER_TEXT}>{text}</Text>
      </Column>
    </Row>
  );
}

function Her({ text, p, enter }: { text: string; p: Palette; enter?: Enter }) {
  return (
    <Row width="full" justify="start" enter={enter}>
      <Column maxWidth="88%" padding={[8, 13]} radius={17} background={p.bubble}>
        <Text size={14} color={p.ink}>{text}</Text>
      </Column>
    </Row>
  );
}

function Working({ icon, text, p }: { icon: string; text: string; p: Palette }) {
  return (
    <Row gap={7} align="center" padding={[2, 4]} enter="fade">
      <Icon name={icon} size={13} color={p.muted} />
      <Text size={13} color={p.muted}>{text}…</Text>
    </Row>
  );
}

function Card({ p, children, enter, padding = [12, 14], gap = 8 }: { p: Palette; children: Child; enter?: Enter; padding?: BoxProps["padding"]; gap?: number }) {
  return (
    <Column width="full" padding={padding} gap={gap} radius={13} background={p.card} border={p.line} enter={enter}>
      {children}
    </Column>
  );
}

type Film = { stage: number; playing: boolean; poke: () => void };
const entering = (film: Film, how: Enter): Enter => (film.playing ? how : undefined);

/** A demo: where Stella is working at the top, the conversation settled at the bottom of the stage. */
function Scene({ icon, where, p, children }: { icon: string; where: string; p: Palette; children: Child }) {
  const live = useContext(Live);
  return (
    <Column width="full" height={live ? "full" : undefined} justify="between" gap={12}>
      <Row gap={6} align="center">
        <Icon name={icon} size={13} color={p.muted} />
        <Text size={12.5} color={p.muted} lines={1}>{where}</Text>
      </Row>
      <Column width="full" gap={8}>
        {children}
      </Column>
    </Column>
  );
}

function Errands({ film, p }: { film: Film; p: Palette }) {
  const s = film.stage;
  return (
    <Scene icon="globe" where="resy.com" p={p}>
      {s >= 1 ? <You text={S.bookATableFor4} enter={entering(film, "pop")} /> : null}
      {s === 2 ? <Working icon="globe" text={S.openingResyCom} p={p} /> : null}
      {s >= 3 ? (
        <Card p={p} enter={entering(film, "rise")} gap={2}>
          <Row width="full" justify="between" align="start" gap={10}>
            <Column gap={2} grow minWidth={0}>
              <Text size={14.5} weight={600} color={p.ink}>Osteria Mozza</Text>
              <Text size={12.5} color={p.muted}>{S.friday730PmParty}</Text>
              <Text size={12.5} color={p.muted}>{S.mainDiningAlexRivera}</Text>
            </Column>
            {s >= 4 ? (
              <Row gap={5} align="center" enter={entering(film, "pop")}>
                <Icon name="circle-check" size={15} color={p.accent} />
                <Text size={13} weight={600} color={p.accent}>{S.reserved}</Text>
              </Row>
            ) : (
              <Text size={13} color={p.muted}>{S.confirming}</Text>
            )}
          </Row>
        </Card>
      ) : null}
      {s >= 5 ? <Her text={S.bookedForFridayAt7} p={p} enter={entering(film, "rise")} /> : null}
      {s >= 6 ? (
        <Card p={p} enter={entering(film, "rise")} padding={[10, 14]}>
          <Row width="full" gap={11} align="center">
            <Icon name="calendar" size={18} color={p.accent} />
            <Column grow gap={1} minWidth={0}>
              <Text size={14} weight={600} color={p.ink}>{S.dinnerAtOsteriaMozza}</Text>
              <Text size={12.5} color={p.muted}>{S.friday730PmOn}</Text>
            </Column>
          </Row>
        </Card>
      ) : null}
    </Scene>
  );
}

function Shopping({ film, p }: { film: Film; p: Palette }) {
  const [choice, setChoice] = useState<"yes" | "hold" | null>(null);
  const s = film.stage;
  const option = (id: "yes" | "hold", label: string) => {
    const on = choice === id;
    return (
      <Tap width="full" padding={[10, 14]} hover={p.control} label={label} onPress={() => { film.poke(); setChoice(id); }}>
        <Row width="full" gap={9} align="center">
          <Icon name={on ? "circle-check" : "circle"} size={16} color={on ? p.accent : p.muted} />
          <Text size={13.5} weight={500} color={p.ink}>{label}</Text>
        </Row>
      </Tap>
    );
  };
  return (
    <Scene icon="globe" where="nike.com" p={p}>
      {s >= 1 ? <You text={S.findTheNikePegasus41} enter={entering(film, "pop")} /> : null}
      {s === 2 ? <Working icon="search" text={S.checkingPrices} p={p} /> : null}
      {s >= 3 ? <Her text={S.theyRe13999With} p={p} enter={entering(film, "rise")} /> : null}
      {s >= 4 ? (
        <Column width="full" gap={8} enter={entering(film, "rise")}>
          <Card p={p} padding={0} gap={0}>
            <Column width="full" padding={[12, 14, 10, 14]} gap={2}>
              <Text size={14.5} weight={600} color={p.ink}>{S.placeThisOrderFor139}</Text>
              <Text size={12.5} color={p.muted}>{S.pegasus41Size10Ships}</Text>
            </Column>
            <Divider />
            {option("yes", S.yesPlaceTheOrder)}
            <Divider />
            {option("hold", S.holdOffForNow)}
          </Card>
          <Row width="full" gap={6} align="center" padding={[0, 4]}>
            <Icon name={choice === "yes" ? "circle-check" : choice === "hold" ? "clock" : "shield-check"} size={13} color={choice === "yes" ? p.accent : p.muted} />
            <Text size={12.5} color={p.muted}>{choice === "yes" ? S.orderedConfirmationNk88421Is : choice === "hold" ? S.okTheyReInYour : S.stellaAlwaysAsksBeforeSpending}</Text>
          </Row>
        </Column>
      ) : null}
    </Scene>
  );
}

type FileId = "expenses" | "summary" | "nda";
const FILES: { id: FileId; name: string; icon: string; heading: string; rows: [string, string][] }[] = [
  { id: "expenses", name: "Q3 Expenses.xlsx", icon: "file-spreadsheet", heading: S.s142RowsSortedByCategory, rows: [[S.travelAndFlights, "$4,280.00"], [S.softwareAndTools, "$1,640.50"], [S.duplicateCharges, S.s2Removed]] },
  { id: "summary", name: "Client Summary.pdf", icon: "file-text", heading: S.onePageSummary, rows: [[S.totalQ3Spend, "$9,840.50"], [S.underBudgetBy, "11.4%"], [S.pages, "1"]] },
  { id: "nda", name: "Acme NDA.pdf", icon: "file-check", heading: S.fromYourDownloads, rows: [[S.counterparty, "Acme Studio LLC"], [S.signatures, S.bothVerified], [S.pages, "4"]] },
];

function Work({ film, p }: { film: Film; p: Palette }) {
  const [selected, setSelected] = useState<FileId>("expenses");
  const active = FILES.find((f) => f.id === selected) ?? FILES[0];
  const s = film.stage;
  return (
    <Scene icon="folder" where={S.onYourComputer} p={p}>
      {s >= 1 ? <You text={S.sortMyQ3ExpensesWrite} enter={entering(film, "pop")} /> : null}
      {s === 2 ? <Working icon="folder-open" text={S.readingYourDownloads} p={p} /> : null}
      {s >= 3 ? <Her text={S.doneISortedAll142} p={p} enter={entering(film, "rise")} /> : null}
      {s >= 4 ? (
        <Card p={p} enter={entering(film, "rise")} gap={8}>
          <Row width="full" gap={6} wrap>
            {FILES.map((file) => {
              const on = file.id === selected;
              return (
                <Tap key={file.id} padding={[4, 9]} radius="full" background={on ? p.control : undefined} border={p.line} hover={p.control} label={file.name} onPress={() => { film.poke(); setSelected(file.id); }}>
                  <Row gap={5} align="center">
                    <Icon name={file.icon} size={13} color={on ? p.accent : p.muted} />
                    <Text size={12.5} weight={on ? 600 : 500} color={on ? p.ink : p.body} lines={1}>{file.name}</Text>
                  </Row>
                </Tap>
              );
            })}
          </Row>
          <Divider />
          <Text size={14} weight={600} color={p.ink}>{active.heading}</Text>
          {active.rows.map(([label, value]) => (
            <Row key={label} width="full" justify="between" gap={8}>
              <Text size={13} color={p.muted}>{label}</Text>
              <Text size={13} weight={500} color={p.ink}>{value}</Text>
            </Row>
          ))}
        </Card>
      ) : null}
    </Scene>
  );
}

const WORKOUTS = [
  { id: "mon", day: S.mon, title: S.upperBody, detail: S.s40Min },
  { id: "tue", day: S.tue, title: S.easy5kRun, detail: S.s28Min },
  { id: "sat", day: S.sat, title: S.longWalk, detail: S.s60Min },
];

function Build({ film, p }: { film: Film; p: Palette }) {
  const [done, setDone] = useState<Record<string, boolean>>({ mon: true, tue: true, sat: false });
  const s = film.stage;
  const checked = (id: string) => (film.playing && s < 5 ? id === "mon" : Boolean(done[id]));
  const count = WORKOUTS.filter((w) => checked(w.id)).length;
  return (
    <Scene icon="layout-grid" where={S.yourApps} p={p}>
      {s >= 1 ? <You text={S.buildMeAWorkoutTracker} enter={entering(film, "pop")} /> : null}
      {s === 2 ? <Working icon="hammer" text={S.buildingYourApp} p={p} /> : null}
      {s >= 3 ? <Her text={S.hereItIsItS} p={p} enter={entering(film, "rise")} /> : null}
      {s >= 4 ? (
        <Card p={p} enter={entering(film, "rise")} gap={8}>
          <Row width="full" justify="between" align="center">
            <Text size={14.5} weight={600} color={p.ink}>{S.thisWeek}</Text>
            <Text size={12.5} color={p.muted}>{S.countDone.replace("{count}", String(count)).replace("{total}", String(WORKOUTS.length))}</Text>
          </Row>
          <Progress value={count / WORKOUTS.length} color={p.accent} />
          <Column width="full">
            {WORKOUTS.map((w) => {
              const on = checked(w.id);
              return (
                <Tap key={w.id} width="full" padding={[8, 0]} label={\`\${w.day} \${w.title}\`} onPress={() => { film.poke(); setDone((d) => ({ ...d, [w.id]: !d[w.id] })); }}>
                  <Row width="full" gap={10} align="center">
                    <Icon name={on ? "square-check" : "square"} size={17} color={on ? p.accent : p.muted} />
                    <Text size={12.5} color={p.muted} width={34}>{w.day}</Text>
                    <Text size={13.5} weight={500} color={on ? p.muted : p.ink} strike={on} grow>{w.title}</Text>
                    <Text size={12.5} color={p.muted}>{w.detail}</Text>
                  </Row>
                </Tap>
              );
            })}
          </Column>
        </Card>
      ) : null}
    </Scene>
  );
}

const SCENES: Record<Tab, (props: { film: Film; p: Palette }) => Child> = { errands: Errands, shopping: Shopping, work: Work, build: Build };

function Segments({ value, onChange, p, narrow }: { value: Tab; onChange: (next: Tab) => void; p: Palette; narrow: boolean }) {
  const [hovered, setHovered] = useState<Tab | null>(null);
  return (
    <Row width={narrow ? "full" : undefined} padding={3} gap={2} radius={11} background={p.surface}>
      {TABS.map((t) => {
        const on = t === value;
        return (
          <Pressable
            key={t}
            grow={narrow}
            padding={[6, narrow ? 8 : 14]}
            radius={8}
            align="center"
            justify="center"
            animate
            background={on ? p.segment : undefined}
            hoverBackground={on ? p.segment : p.surface}
            pressBackground={on ? p.segment : p.surface}
            shadow={on && !p.dark ? "sm" : undefined}
            label={LABEL[t]}
            onHover={(inside) => setHovered(inside ? t : null)}
            onPress={() => onChange(t)}
          >
            <Text size={13.5} weight={on ? 600 : 500} color={on ? p.ink : hovered === t ? p.body : p.muted} lines={1}>
              {LABEL[t]}
            </Text>
          </Pressable>
        );
      })}
    </Row>
  );
}

const stageAt = (tab: Tab, ms: number): number => BEATS[tab].filter((b) => ms >= b).length;

export default function MeetStellaWelcome() {
  const p = usePalette();
  const { width } = useViewport();
  const narrow = width > 0 && width < 440;
  const [tab, setTab] = useState<Tab>("errands");
  // Time comes from the clock, so the demos keep pace however often frames arrive.
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [round, setRound] = useState(0);
  const [auto, setAuto] = useState(true);
  const [held, setHeld] = useState<number | null>(null);
  const end = BEATS[tab][BEATS[tab].length - 1];
  const ms = held ?? now - startedAt;
  const go = (next: Tab) => {
    const at = Date.now();
    setTab(next);
    setStartedAt(at);
    setNow(at);
    setHeld(null);
  };
  useFrame(() => {
    if (held !== null) return;
    const at = Date.now();
    const elapsed = at - startedAt;
    if (!auto) {
      if (elapsed >= end) setHeld(end);
      else setNow(at);
      return;
    }
    if (elapsed < LENGTH[tab]) return setNow(at);
    const i = TABS.indexOf(tab);
    if (i === TABS.length - 1 && round + 1 >= ROUNDS) {
      setAuto(false);
      setTab("errands");
      setHeld(BEATS.errands[BEATS.errands.length - 1]);
      return;
    }
    if (i === TABS.length - 1) setRound(round + 1);
    go(TABS[(i + 1) % TABS.length]);
  });
  const stage = stageAt(tab, ms);
  const film: Film = { stage, playing: stage < BEATS[tab].length, poke: () => { setAuto(false); setHeld(end); } };
  const Current = SCENES[tab];
  const pick = (t: Tab) => { go(t); setAuto(true); setRound(ROUNDS - 1); };
  return (
    <Column width="full" gap={10}>
      <Row width="full">
        <Segments value={tab} onChange={pick} p={p} narrow={narrow} />
      </Row>
      <Column width="full" padding={narrow ? 12 : 14} radius={18} background={p.surface}>
        <Stack width="full">
          <Row width="full" align="start" hidden>
            <Live.Provider value={false}>
              {TABS.map((t) => {
                const Sized = SCENES[t];
                return (
                  <Column key={t} width="full" minWidth="full" shrink={0}>
                    <Sized film={{ stage: BEATS[t].length, playing: false, poke: () => undefined }} p={p} />
                  </Column>
                );
              })}
            </Live.Provider>
          </Row>
          <Column key={tab} width="full" height="full" enter="fade">
            <Current film={film} p={p} />
          </Column>
        </Stack>
      </Column>
      <Row width="full" gap={4} padding={[0, 2]}>
        {TABS.map((t, i) => {
          const on = t === tab;
          const fill = on ? (auto ? Math.min(1, ms / LENGTH[t]) : 1) : auto && i < TABS.indexOf(tab) ? 1 : 0;
          return (
            <Pressable key={t} grow padding={[5, 0]} hoverBackground="transparent" pressBackground="transparent" label={LABEL[t]} onPress={() => pick(t)}>
              <Row width="full" height={3} radius="full" background={p.rail}>
                <Row width={\`\${Math.round(fill * 1000) / 10}%\`} height={3} radius="full" background={on ? p.ink : p.muted} />
              </Row>
            </Pressable>
          );
        })}
      </Row>
    </Column>
  );
}`;
