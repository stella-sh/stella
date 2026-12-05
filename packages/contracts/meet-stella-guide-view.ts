export const MEET_STELLA_GUIDE_VIEW_PATH = "stella-guide/meet-stella.view.tsx";

export const MEET_STELLA_GUIDE_VIEW_SOURCE: string = `import {
  Canvas,
  Column,
  Divider,
  Icon,
  Image,
  Pressable,
  Progress,
  Row,
  Spacer,
  Stack,
  Text,
  createContext,
  stella,
  useContext,
  useEffect,
  useFrame,
  useMemo,
  useRef,
  useState,
  useTheme,
  useViewport,
  type BoxProps,
  type Child,
} from "@stella/view";

// Stella's mark, drawn from the app's own art (mark/stella), 132 px for a 44 pt slot.
const MARK = "data:image/png;base64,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";

const USER_BUBBLE = "#2871c9";
const USER_TEXT = "#f5faff";

type Palette = {
  dark: boolean;
  surface: string;
  card: string;
  line: string;
  bubble: string;
  track: string;
  segment: string;
  control: string;
  controlHover: string;
  rowHover: string;
  ink: string;
  body: string;
  muted: string;
  accent: string;
  paper: string;
  paperCard: string;
  paperLine: string;
  paperBubble: string;
};

function usePalette(): Palette {
  const { dark } = useTheme();
  return useMemo(
    () =>
      dark
        ? {
            dark,
            surface: "#262629",
            card: "#323236",
            line: "#404046",
            bubble: "#3c3c40",
            track: "#2a2a2d",
            segment: "#4d4d53",
            control: "#38383c",
            controlHover: "#444449",
            rowHover: "#262629",
            ink: "#f5f5f7",
            body: "#bdbdc5",
            muted: "#9d9da6",
            accent: "#5ea3f2",
            paper: "#2c271f",
            paperCard: "#373027",
            paperLine: "#4a4134",
            paperBubble: "#40382d",
          }
        : {
            dark,
            surface: "#f5f5f7",
            card: "#ffffff",
            line: "#e3e3e8",
            bubble: "#e8e8ed",
            track: "#f0f0f3",
            segment: "#ffffff",
            control: "#e8e8ed",
            controlHover: "#dedee4",
            rowHover: "#f5f5f7",
            ink: "#111113",
            body: "#47474e",
            muted: "#6a6a72",
            accent: "#2871c9",
            paper: "#f7f1e5",
            paperCard: "#fffaf2",
            paperLine: "#e6ddcc",
            paperBubble: "#ece3d1",
          },
    [dark],
  );
}

type Look = { p: Palette; narrow: boolean };
type Enter = "fade" | "rise" | "pop" | undefined;

// ------------------------------------------------------------------ film

// A demo rests on its finished state. Play runs it again as a short film: each beat (ms from the
// start) moves it one stage on, and the last one lands back on the finished state.
type Film = { stage: number; playing: boolean; played: boolean; total: number; play: () => void; skip: () => void };

function useFilm(beats: number[]): Film {
  const end = beats.length;
  const [stage, setStage] = useState(end);
  const [playing, setPlaying] = useState(false);
  const [played, setPlayed] = useState(false);
  const timers = useRef<number[]>([]);
  const clear = () => {
    for (const id of timers.current) clearTimeout(id);
    timers.current = [];
  };
  useEffect(() => {
    // A new copy of the view (its source saved mid-film) keeps \`stage\` and \`playing\` but not the timers
    // that advanced them: land on the finished film rather than freeze on that beat.
    if (playing && timers.current.length === 0) {
      setStage(end);
      setPlaying(false);
    }
    return clear;
  }, []);
  const play = () => {
    clear();
    setStage(0);
    setPlaying(true);
    setPlayed(true);
    beats.forEach((ms, i) => {
      timers.current.push(
        setTimeout(() => {
          setStage(i + 1);
          if (i + 1 === end) setPlaying(false);
        }, ms),
      );
    });
  };
  const skip = () => {
    clear();
    setStage(end);
    setPlaying(false);
  };
  return { stage, playing, played, total: beats[end - 1] ?? 1, play, skip };
}

/** How a part enters: only while the film plays, so a tab switch fades in whole instead. */
const entering = (film: Film, how: Enter): Enter => (film.playing ? how : undefined);

// Layers that only hold a demo's size render without presses (see Demo).
const Live = createContext(true);

function Tap({
  onPress,
  hover,
  label,
  children,
  ...box
}: BoxProps & { onPress?: () => void; hover?: string; label?: string }) {
  const live = useContext(Live);
  if (!live || !onPress) return <Column {...box}>{children}</Column>;
  return (
    <Pressable {...box} onPress={onPress} hoverBackground={hover} label={label}>
      {children}
    </Pressable>
  );
}

function Ring({ total, p }: { total: number; p: Palette }) {
  const [t, setT] = useState(0);
  useFrame((dt) => setT((v) => Math.min(total, v + dt)));
  const f = Math.min(0.999, t / total);
  return (
    <Canvas
      width={28}
      height={28}
      draw={(g) => {
        g.circle(14, 14, 11, { stroke: p.line, width: 2 });
        const a = -Math.PI / 2 + f * 2 * Math.PI;
        g.path(\`M 14 3 A 11 11 0 \${f > 0.5 ? 1 : 0} 1 \${14 + 11 * Math.cos(a)} \${14 + 11 * Math.sin(a)}\`, {
          stroke: p.accent,
          width: 2,
          cap: "round",
        });
        g.rect(11, 11, 6, 6, { fill: p.body, radius: 1.5 });
      }}
    />
  );
}

function PlayButton({ film, p }: { film: Film; p: Palette }) {
  const live = useContext(Live);
  if (film.playing && live) {
    return (
      <Tap width={28} height={28} radius="full" align="center" justify="center" tooltip="Skip to the end" label="Skip to the end" onPress={film.skip}>
        <Ring total={film.total} p={p} />
      </Tap>
    );
  }
  return (
    <Tap padding={[5, 10, 5, 8]} radius="full" hover={p.control} label={film.played ? "Replay" : "Play"} onPress={film.play}>
      <Row gap={5} align="center">
        <Icon name="play" size={12} color={p.muted} />
        <Text size={12.5} weight={500} color={p.muted}>
          {film.played ? "Replay" : "Play"}
        </Text>
      </Row>
    </Tap>
  );
}

// ------------------------------------------------------------------ chat parts

function You({ text, p, enter, size = 14.5 }: { text: string; p: Palette; enter?: Enter; size?: number }) {
  return (
    <Row width="full" justify="end" enter={enter}>
      <Column maxWidth="84%" padding={[9, 14]} radius={18} background={USER_BUBBLE}>
        <Text size={size} color={USER_TEXT}>
          {text}
        </Text>
      </Column>
    </Row>
  );
}

function Her({
  text,
  p,
  enter,
  background,
  size = 14.5,
}: {
  text: string;
  p: Palette;
  enter?: Enter;
  background?: string;
  size?: number;
}) {
  return (
    <Row width="full" justify="start" enter={enter}>
      <Column maxWidth="88%" padding={[9, 14]} radius={18} background={background ?? p.bubble}>
        <Text size={size} color={p.ink}>
          {text}
        </Text>
      </Column>
    </Row>
  );
}

/** The step Stella is on while a film plays. */
function Working({ icon, text, p }: { icon: string; text: string; p: Palette }) {
  return (
    <Row gap={7} align="center" padding={[2, 4]} enter="fade">
      <Icon name={icon} size={13} color={p.muted} />
      <Text size={13} color={p.muted}>
        {text}…
      </Text>
    </Row>
  );
}

function Stamp({ text, p, enter }: { text: string; p: Palette; enter?: Enter }) {
  return (
    <Row width="full" justify="center" enter={enter}>
      <Text size={12.5} color={p.muted}>
        {text}
      </Text>
    </Row>
  );
}

function Card({
  p,
  children,
  enter,
  padding = [14, 16],
  gap = 10,
  background,
  border,
}: {
  p: Palette;
  children: Child;
  enter?: Enter;
  padding?: BoxProps["padding"];
  gap?: number;
  background?: string;
  border?: string;
}) {
  return (
    <Column width="full" padding={padding} gap={gap} radius={14} background={background ?? p.card} border={border ?? p.line} enter={enter}>
      {children}
    </Column>
  );
}

function Meta({ icon, text, p }: { icon: string; text: string; p: Palette }) {
  return (
    <Row gap={6} align="center">
      <Icon name={icon} size={13} color={p.muted} />
      <Text size={12.5} color={p.muted} lines={1}>
        {text}
      </Text>
    </Row>
  );
}

/** A demo: its context on the left, the play button on the right, then the conversation. */
function Demo({ film, p, meta, children }: { film: Film; p: Palette; meta?: Child; children: Child }) {
  return (
    <Column width="full" gap={12}>
      <Row width="full" height={28} justify="between" align="center" gap={8}>
        <Row grow minWidth={0} gap={14} align="center">
          {meta}
        </Row>
        <PlayButton film={film} p={p} />
      </Row>
      {children}
    </Column>
  );
}

// ------------------------------------------------------------------ frame

function Segments<T extends string>({
  items,
  value,
  onChange,
  p,
  narrow,
}: {
  items: { value: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
  p: Palette;
  narrow: boolean;
}) {
  const [hovered, setHovered] = useState<T | null>(null);
  return (
    <Row width={narrow ? "full" : undefined} padding={3} gap={2} radius={11} background={p.track}>
      {items.map((item) => {
        const on = item.value === value;
        return (
          <Pressable
            key={item.value}
            grow={narrow}
            padding={[6, narrow ? 8 : 14]}
            radius={8}
            align="center"
            justify="center"
            animate
            background={on ? p.segment : undefined}
            hoverBackground={on ? p.segment : p.track}
            pressBackground={on ? p.segment : p.track}
            shadow={on && !p.dark ? "sm" : undefined}
            label={item.label}
            onHover={(inside) => setHovered(inside ? item.value : null)}
            onPress={() => onChange(item.value)}
          >
            <Text size={13.5} weight={on ? 600 : 500} color={on ? p.ink : hovered === item.value ? p.body : p.muted} lines={1}>
              {item.label}
            </Text>
          </Pressable>
        );
      })}
    </Row>
  );
}

/**
 * Tabs over one soft surface. Hidden finished copies of every tab (laid out, but not drawn, pressed or
 * read aloud) sit side by side underneath,
 * each at the surface's full width, so the surface is always as tall as its tallest tab: switching
 * tabs or playing a film never moves the page below, at any width.
 */
function Stage<T extends string>({
  p,
  narrow,
  tabs,
  value,
  onChange,
  all,
  background,
  render,
}: Look & {
  tabs?: { value: T; label: string }[];
  value: T;
  onChange?: (next: T) => void;
  all?: T[];
  background?: string;
  render: (tab: T, sizer: boolean) => Child;
}) {
  return (
    <Column width="full" gap={12}>
      {tabs && onChange ? (
        <Row width="full">
          <Segments items={tabs} value={value} onChange={onChange} p={p} narrow={narrow} />
        </Row>
      ) : null}
      <Column width="full" padding={narrow ? 14 : 20} radius={20} background={background ?? p.surface} animate>
        <Stack width="full">
          <Row width="full" align="start" hidden>
            <Live.Provider value={false}>
              {(all ?? tabs?.map((t) => t.value) ?? [value]).map((t) => (
                <Column key={t} width="full" minWidth="full" shrink={0}>
                  {render(t, true)}
                </Column>
              ))}
            </Live.Provider>
          </Row>
          <Column width="full">
            <Column key={value} width="full" enter="fade">
              {render(value, false)}
            </Column>
          </Column>
        </Stack>
      </Column>
    </Column>
  );
}

function Section({ title, line, p, narrow, children }: Look & { title: string; line: string; children: Child }) {
  return (
    <Column width="full">
      <Text size={narrow ? 22 : 24} weight={600} color={p.ink}>
        {title}
      </Text>
      <Spacer size={4} />
      <Text size={15.5} color={p.body}>
        {line}
      </Text>
      <Spacer size={20} />
      {children}
    </Column>
  );
}

// ------------------------------------------------------------------ hero: four errands

type ShowcaseTab = "errands" | "shopping" | "work" | "build";

function ErrandsDemo({ p }: Look) {
  const film = useFilm([150, 950, 1800, 2750, 3400, 4100]);
  const s = film.stage;
  return (
    <Demo film={film} p={p} meta={<Meta icon="globe" text="resy.com" p={p} />}>
      {s >= 1 ? (
        <You p={p} enter={entering(film, "pop")} text="Book a table for 4 at Osteria Mozza this Friday around 7:30 and put it on my calendar." />
      ) : null}
      {s === 2 ? <Working icon="globe" text="Opening resy.com" p={p} /> : null}
      {s >= 3 ? (
        <Card p={p} enter={entering(film, "rise")}>
          <Row width="full" justify="between" align="start" gap={10}>
            <Column gap={2} grow minWidth={0}>
              <Text size={15} weight={600} color={p.ink}>
                Osteria Mozza
              </Text>
              <Text size={13} color={p.muted}>
                Friday · 7:30 PM · Party of 4
              </Text>
              <Text size={13} color={p.muted}>
                Main dining · Alex Rivera
              </Text>
            </Column>
            {s >= 4 ? (
              <Row gap={5} align="center" enter={entering(film, "pop")}>
                <Icon name="circle-check" size={15} color={p.accent} />
                <Text size={13.5} weight={600} color={p.accent}>
                  Reserved
                </Text>
              </Row>
            ) : (
              <Text size={13.5} color={p.muted}>
                Confirming…
              </Text>
            )}
          </Row>
        </Card>
      ) : null}
      {s >= 5 ? (
        <Her p={p} enter={entering(film, "rise")} text="Booked for Friday at 7:30. Confirmation #4819, and it's on your calendar." />
      ) : null}
      {s >= 6 ? (
        <Card p={p} enter={entering(film, "rise")}>
          <Row width="full" gap={12} align="center">
            <Icon name="calendar" size={20} color={p.accent} />
            <Column grow gap={1} minWidth={0}>
              <Text size={14.5} weight={600} color={p.ink}>
                Dinner at Osteria Mozza
              </Text>
              <Text size={12.5} color={p.muted}>
                Friday · 7:30 PM · On your calendar
              </Text>
            </Column>
          </Row>
        </Card>
      ) : null}
    </Demo>
  );
}

function ShoppingDemo({ p }: Look) {
  const film = useFilm([150, 1000, 2100, 3000]);
  const [choice, setChoice] = useState<"yes" | "hold" | null>(null);
  const s = film.stage;
  const option = (id: "yes" | "hold", label: string) => {
    const on = choice === id;
    return (
      <Tap width="full" padding={[12, 16]} hover={p.rowHover} label={label} onPress={() => setChoice(id)}>
        <Row width="full" gap={10} align="center">
          <Icon name={on ? "circle-check" : "circle"} size={17} color={on ? p.accent : p.muted} />
          <Text size={14.5} weight={500} color={p.ink}>
            {label}
          </Text>
        </Row>
      </Tap>
    );
  };
  return (
    <Demo film={film} p={p} meta={<Meta icon="globe" text="nike.com" p={p} />}>
      {s >= 1 ? <You p={p} enter={entering(film, "pop")} text="Find the Nike Pegasus 41 in size 10 and take it to checkout." /> : null}
      {s === 2 ? <Working icon="search" text="Checking prices" p={p} /> : null}
      {s >= 3 ? <Her p={p} enter={entering(film, "rise")} text="They're $139.99 with free delivery Thursday. I'm at checkout." /> : null}
      {s >= 4 ? (
        <Column width="full" gap={10} enter={entering(film, "rise")}>
          <Card p={p} padding={0} gap={0}>
            <Column width="full" padding={[14, 16, 12, 16]} gap={2}>
              <Text size={15} weight={600} color={p.ink}>
                Place this order for $139.99?
              </Text>
              <Text size={13} color={p.muted}>
                Pegasus 41 · Size 10 · Ships to Home
              </Text>
            </Column>
            <Divider />
            {option("yes", "Yes, place the order")}
            <Divider />
            {option("hold", "Hold off for now")}
          </Card>
          {choice ? (
            <Row key={choice} width="full" gap={6} align="center" enter="rise">
              <Icon name={choice === "yes" ? "circle-check" : "clock"} size={14} color={choice === "yes" ? p.accent : p.muted} />
              <Text size={13} color={p.body}>
                {choice === "yes" ? "Ordered. Confirmation #NK-88421 is in your inbox." : "OK. They're in your cart when you want them."}
              </Text>
            </Row>
          ) : (
            <Text size={13} color={p.muted}>
              Stella always asks before spending money.
            </Text>
          )}
        </Column>
      ) : null}
    </Demo>
  );
}

type WorkFileId = "expenses" | "summary" | "nda";

const WORK_FILES: { id: WorkFileId; name: string; icon: string; heading: string; rows: [string, string][] }[] = [
  {
    id: "expenses",
    name: "Q3 Expenses.xlsx",
    icon: "file-spreadsheet",
    heading: "142 rows, sorted by category",
    rows: [
      ["Travel and flights", "$4,280.00"],
      ["Software and tools", "$1,640.50"],
      ["Duplicate charges", "2 removed"],
    ],
  },
  {
    id: "summary",
    name: "Client Summary.pdf",
    icon: "file-text",
    heading: "One-page summary",
    rows: [
      ["Total Q3 spend", "$9,840.50"],
      ["Under budget by", "11.4%"],
      ["Pages", "1"],
    ],
  },
  {
    id: "nda",
    name: "Acme NDA.pdf",
    icon: "file-check",
    heading: "From your Downloads",
    rows: [
      ["Counterparty", "Acme Studio LLC"],
      ["Signatures", "Both verified"],
      ["Pages", "4"],
    ],
  },
];

function WorkDemo({ p, narrow }: Look) {
  const film = useFilm([150, 1000, 2200, 3000]);
  const [selected, setSelected] = useState<WorkFileId>("expenses");
  const active = WORK_FILES.find((f) => f.id === selected) ?? WORK_FILES[0];
  const s = film.stage;
  return (
    <Demo film={film} p={p} meta={<Meta icon="folder" text="On your computer" p={p} />}>
      {s >= 1 ? (
        <You p={p} enter={entering(film, "pop")} text="Sort my Q3 expenses, write a client summary and grab the signed NDA." />
      ) : null}
      {s === 2 ? <Working icon="folder-open" text="Reading your Downloads" p={p} /> : null}
      {s >= 3 ? <Her p={p} enter={entering(film, "rise")} text="Done. I sorted all 142 rows and caught 2 duplicate charges." /> : null}
      {s >= 4 ? (
        <Column width="full" gap={12} enter={entering(film, "rise")}>
          <Row width="full" gap={8} wrap>
            {WORK_FILES.map((file) => {
              const on = file.id === selected;
              return (
                <Tap key={file.id} padding={[6, 12]} radius="full" background={p.card} border={p.line} hover={p.card} label={file.name} onPress={() => setSelected(file.id)}>
                  <Row gap={6} align="center">
                    <Icon name={file.icon} size={14} color={on ? p.accent : p.muted} />
                    <Text size={13.5} weight={on ? 600 : 500} color={on ? p.accent : p.body}>
                      {file.name}
                    </Text>
                  </Row>
                </Tap>
              );
            })}
          </Row>
          <Card p={p} gap={12}>
            {narrow ? null : (
              <Text size={14} weight={600} color={p.ink}>
                {active.heading}
              </Text>
            )}
            {active.rows.map(([label, value]) => (
              <Row key={label} width="full" justify="between" gap={8}>
                <Text size={13.5} color={p.muted}>
                  {label}
                </Text>
                <Text size={13.5} weight={500} color={p.ink}>
                  {value}
                </Text>
              </Row>
            ))}
          </Card>
        </Column>
      ) : null}
    </Demo>
  );
}

const WORKOUTS = [
  { id: "mon", day: "Mon", title: "Upper body", detail: "40 min" },
  { id: "tue", day: "Tue", title: "Easy 5K run", detail: "28 min" },
  { id: "sat", day: "Sat", title: "Long walk", detail: "60 min" },
];

function BuildDemo({ p }: Look) {
  const film = useFilm([150, 1000, 2200, 3000, 3600]);
  const [done, setDone] = useState<Record<string, boolean>>({ mon: true, tue: true, sat: false });
  const s = film.stage;
  // The film ticks one workout off at the end, as if the app were already in use.
  const checked = (id: string) => (film.playing && s < 5 ? id === "mon" : Boolean(done[id]));
  const count = WORKOUTS.filter((w) => checked(w.id)).length;
  return (
    <Demo film={film} p={p} meta={<Meta icon="layout-grid" text="Your Apps" p={p} />}>
      {s >= 1 ? <You p={p} enter={entering(film, "pop")} text="Build me a workout tracker I can use on my computer and phone." /> : null}
      {s === 2 ? <Working icon="hammer" text="Building your app" p={p} /> : null}
      {s >= 3 ? <Her p={p} enter={entering(film, "rise")} text="Here it is. It's in your Apps and syncs to your phone." /> : null}
      {s >= 4 ? (
        <Card p={p} enter={entering(film, "rise")} gap={12}>
          <Row width="full" justify="between" align="center">
            <Text size={15} weight={600} color={p.ink}>
              This week
            </Text>
            <Text size={13} color={p.muted}>
              {count} of {WORKOUTS.length} done
            </Text>
          </Row>
          <Progress value={count / WORKOUTS.length} color={p.accent} />
          <Column width="full">
            {WORKOUTS.map((w) => {
              const on = checked(w.id);
              return (
                <Tap key={w.id} width="full" padding={[9, 0]} label={\`\${w.day} \${w.title}\`} onPress={() => setDone((d) => ({ ...d, [w.id]: !d[w.id] }))}>
                  <Row width="full" gap={10} align="center">
                    <Icon name={on ? "square-check" : "square"} size={18} color={on ? p.accent : p.muted} />
                    <Text size={13} color={p.muted} width={32}>
                      {w.day}
                    </Text>
                    <Text size={14} weight={500} color={on ? p.muted : p.ink} strike={on} grow>
                      {w.title}
                    </Text>
                    <Text size={13} color={p.muted}>
                      {w.detail}
                    </Text>
                  </Row>
                </Tap>
              );
            })}
          </Column>
        </Card>
      ) : null}
    </Demo>
  );
}

function Showcase({ p, narrow }: Look) {
  const [tab, setTab] = useState<ShowcaseTab>("errands");
  return (
    <Stage
      p={p}
      narrow={narrow}
      value={tab}
      onChange={setTab}
      tabs={[
        { value: "errands", label: "Errands" },
        { value: "shopping", label: "Shopping" },
        { value: "work", label: "Work" },
        { value: "build", label: "Build" },
      ]}
      render={(t) =>
        t === "errands" ? (
          <ErrandsDemo p={p} narrow={narrow} />
        ) : t === "shopping" ? (
          <ShoppingDemo p={p} narrow={narrow} />
        ) : t === "work" ? (
          <WorkDemo p={p} narrow={narrow} />
        ) : (
          <BuildDemo p={p} narrow={narrow} />
        )
      }
    />
  );
}

// ------------------------------------------------------------------ 1. anywhere

type AnywhereTab = "file" | "task";

const ANYWHERE: Record<AnywhereTab, { ask: string; step: string; reply: string; icon: string; name: string; meta: string }> = {
  file: {
    ask: "Send me the lease PDF from the Desktop on my Mac.",
    step: "Looking on your MacBook",
    reply: "Here it is, straight from your MacBook.",
    icon: "file-text",
    name: "Apartment Lease.pdf",
    meta: "1.4 MB · 12 pages",
  },
  task: {
    ask: "Export the birthday montage on my computer and send it here.",
    step: "Rendering on your MacBook",
    reply: "Done. It's ready to play or save.",
    icon: "circle-play",
    name: "Birthday Montage.mp4",
    meta: "1080p · 2:14",
  },
};

function AnywhereDemo({ p, tab }: Look & { tab: AnywhereTab }) {
  const film = useFilm([150, 950, 2100, 2900]);
  const c = ANYWHERE[tab];
  const s = film.stage;
  return (
    <Demo film={film} p={p} meta={<Meta icon="smartphone" text="On your phone" p={p} />}>
      {s >= 1 ? <You p={p} enter={entering(film, "pop")} text={c.ask} /> : null}
      {s === 2 ? <Working icon="laptop" text={c.step} p={p} /> : null}
      {s >= 3 ? <Her p={p} enter={entering(film, "rise")} text={c.reply} /> : null}
      {s >= 4 ? (
        <Card p={p} enter={entering(film, "rise")}>
          <Row width="full" gap={12} align="center">
            <Icon name={c.icon} size={22} color={p.accent} />
            <Column grow gap={1} minWidth={0}>
              <Text size={14.5} weight={600} color={p.ink} lines={1}>
                {c.name}
              </Text>
              <Text size={12.5} color={p.muted}>
                {c.meta}
              </Text>
            </Column>
          </Row>
        </Card>
      ) : null}
    </Demo>
  );
}

function AnywhereSection({ p, narrow }: Look) {
  const [tab, setTab] = useState<AnywhereTab>("file");
  return (
    <Section title="Text Stella from anywhere" line="Your computer does the work while you're out." p={p} narrow={narrow}>
      <Stage
        p={p}
        narrow={narrow}
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "file", label: "Grab a file" },
          { value: "task", label: "Run a task" },
        ]}
        render={(t) => <AnywhereDemo p={p} narrow={narrow} tab={t} />}
      />
    </Section>
  );
}

// ------------------------------------------------------------------ 2. watches

type WatchTab = "flight" | "restock" | "email";

const WATCHES: Record<WatchTab, { ask: string; title: string; cadence: string; checks: number; when: string; reply: string }> = {
  flight: {
    ask: "Tell me if nonstop flights from Denver to Tokyo drop under $750.",
    title: "Denver to Tokyo under $750",
    cadence: "Checks every hour",
    checks: 84,
    when: "Thursday, 6:14 AM",
    reply: "It just dropped to $689 nonstop on United. Want me to book it?",
  },
  restock: {
    ask: "Tell me the second the black espresso grinder is back in stock.",
    title: "Espresso grinder restock",
    cadence: "Checks every 30 minutes",
    checks: 19,
    when: "Tuesday, 2:08 PM",
    reply: "It's back at $199 and only 6 are left. Want me to get one?",
  },
  email: {
    ask: "Ping my phone when Sarah replies about the contract.",
    title: "Sarah's reply on the contract",
    cadence: "Watches your inbox",
    checks: 41,
    when: "Today, 4:42 PM",
    reply: "Sarah replied. She's fine with the timeline and sent the final PDF.",
  },
};

function WatchDemo({ p, tab }: Look & { tab: WatchTab }) {
  const film = useFilm([150, 900, 1700, 3100, 3600, 4200]);
  const c = WATCHES[tab];
  const s = film.stage;
  const [checks, setChecks] = useState(c.checks);
  useEffect(() => {
    if (!film.playing) {
      setChecks(c.checks);
      return;
    }
    if (s < 3) {
      setChecks(0);
      return;
    }
    if (s > 3) return;
    const id = setInterval(() => setChecks((n) => Math.min(c.checks, n + Math.ceil(c.checks / 22))), 60);
    return () => clearInterval(id);
  }, [film.playing, s, c.checks]);
  return (
    <Demo film={film} p={p} meta={<Meta icon="cloud" text="Runs in the cloud" p={p} />}>
      {s >= 1 ? <You p={p} enter={entering(film, "pop")} text={c.ask} /> : null}
      {s === 2 ? <Working icon="eye" text="Setting up the watch" p={p} /> : null}
      {s >= 3 ? (
        <Card p={p} enter={entering(film, "rise")} gap={10}>
          <Row width="full" gap={12} align="center">
            <Icon name="clock" size={20} color={p.accent} />
            <Column grow gap={1} minWidth={0}>
              <Text size={14.5} weight={600} color={p.ink}>
                {c.title}
              </Text>
              <Text size={12.5} color={p.muted}>
                {c.cadence}
              </Text>
            </Column>
          </Row>
          <Row gap={7} align="center">
            <Icon name="bell-off" size={13} color={p.muted} />
            <Text size={13} color={p.muted}>
              Checked {checks} times. Nothing to report.
            </Text>
          </Row>
        </Card>
      ) : null}
      {s >= 5 ? <Stamp p={p} enter={entering(film, "fade")} text={c.when} /> : null}
      {s >= 6 ? <Her p={p} enter={entering(film, "rise")} text={c.reply} /> : null}
    </Demo>
  );
}

function WatchSection({ p, narrow }: Look) {
  const [tab, setTab] = useState<WatchTab>("flight");
  return (
    <Section title="Stella keeps watch" line="Even with your computer off. Silent until something changes." p={p} narrow={narrow}>
      <Stage
        p={p}
        narrow={narrow}
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "flight", label: "Flight price" },
          { value: "restock", label: "Restock" },
          { value: "email", label: "Email" },
        ]}
        render={(t) => <WatchDemo p={p} narrow={narrow} tab={t} />}
      />
    </Section>
  );
}

// ------------------------------------------------------------------ 3. memory

type MemoryTab = "months" | "prefs";

const MEMORY: Record<MemoryTab, { then: string; said: string; noted: string; ask: string; step: string; reply: string }> = {
  months: {
    then: "Months ago",
    said: "Loved Uncle near Union Station. Spicy miso, extra noodles.",
    noted: "Noted. I'll remember Uncle.",
    ask: "What was that ramen place I loved?",
    step: "Searching your chat",
    reply: "Uncle. You had the spicy miso with extra noodles. Want me to check the wait tonight?",
  },
  prefs: {
    then: "2 months ago",
    said: "When I fly, I want a window seat and nothing before 8 AM.",
    noted: "Got it. Window seats, nothing before 8.",
    ask: "Find me a flight to Austin next Thursday.",
    step: "Checking flights",
    reply: "Three nonstops after 8 AM still have window seats. Best is Delta at 9:40 AM for $218.",
  },
};

function MemoryDemo({ p, tab }: Look & { tab: MemoryTab }) {
  const film = useFilm([150, 700, 1500, 2300, 3300]);
  const c = MEMORY[tab];
  const s = film.stage;
  return (
    <Demo film={film} p={p}>
      {s >= 1 ? (
        <Column width="full" gap={10} opacity={0.6} enter={entering(film, "fade")}>
          <Stamp p={p} text={c.then} />
          <You p={p} text={c.said} />
          {s >= 2 ? <Her p={p} enter={entering(film, "rise")} text={c.noted} /> : null}
        </Column>
      ) : null}
      {s >= 3 ? (
        <Column width="full" gap={10} padding={[6, 0, 0, 0]} enter={entering(film, "pop")}>
          <Stamp p={p} text="Today" />
          <You p={p} text={c.ask} />
        </Column>
      ) : null}
      {s === 4 ? <Working icon="search" text={c.step} p={p} /> : null}
      {s >= 5 ? <Her p={p} enter={entering(film, "rise")} text={c.reply} /> : null}
    </Demo>
  );
}

function MemorySection({ p, narrow }: Look) {
  const [tab, setTab] = useState<MemoryTab>("months");
  return (
    <Section title="One chat that remembers" line="No threads. No starting over." p={p} narrow={narrow}>
      <Stage
        p={p}
        narrow={narrow}
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "months", label: "From months ago" },
          { value: "prefs", label: "Your preferences" },
        ]}
        render={(t) => <MemoryDemo p={p} narrow={narrow} tab={t} />}
      />
    </Section>
  );
}

// ------------------------------------------------------------------ 4. plans

type PlanId = "claude" | "chatgpt" | "gemini";

const PLANS: { id: PlanId; name: string; tier: string; ask: string; reply: string }[] = [
  {
    id: "claude",
    name: "Claude",
    tier: "Pro or Max",
    ask: "Use Claude to rewrite this email so it sounds warm but firm.",
    reply: "Here's a warmer draft that still holds the line.",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    tier: "Plus or Pro",
    ask: "Use ChatGPT to brainstorm 10 names for a neighborhood bakery.",
    reply: "Here are 10, grouped by feel.",
  },
  {
    id: "gemini",
    name: "Gemini",
    tier: "Google AI Pro or Ultra",
    ask: "Use Gemini to turn 40 pages of lecture notes into a study guide.",
    reply: "Done. Six main themes and a 10-question practice quiz.",
  },
];

function PlansDemo({ p, plan, onPick }: Look & { plan: PlanId; onPick: (id: PlanId) => void }) {
  const film = useFilm([150, 950, 1800, 2900]);
  const active = PLANS.find((x) => x.id === plan) ?? PLANS[0];
  const s = film.stage;
  return (
    <Demo film={film} p={p}>
      {s >= 1 ? <You p={p} enter={entering(film, "pop")} text={active.ask} /> : null}
      {s >= 2 ? (
        <Card p={p} padding={0} gap={0} enter={entering(film, "rise")}>
          {PLANS.map((x, i) => {
            const on = x.id === plan;
            return (
              <Column key={x.id} width="full">
                {i > 0 ? <Divider /> : null}
                <Tap width="full" padding={[11, 16]} hover={on ? undefined : p.rowHover} label={\`Use \${x.name}\`} onPress={on ? undefined : () => onPick(x.id)}>
                  <Row width="full" justify="between" align="center" gap={10}>
                    <Column gap={1} grow minWidth={0}>
                      <Text size={14.5} weight={600} color={p.ink}>
                        {x.name}
                      </Text>
                      <Text size={12.5} color={p.muted}>
                        {x.tier}
                      </Text>
                    </Column>
                    <Text size={13.5} weight={on ? 600 : 400} color={on ? p.accent : p.muted}>
                      {on ? "In use" : "Connected"}
                    </Text>
                  </Row>
                </Tap>
              </Column>
            );
          })}
        </Card>
      ) : null}
      {s === 3 ? <Working icon="sparkles" text={\`Working in \${active.name}\`} p={p} /> : null}
      {s >= 4 ? <Her p={p} enter={entering(film, "rise")} text={active.reply} /> : null}
    </Demo>
  );
}

function PlansSection({ p, narrow }: Look) {
  const [plan, setPlan] = useState<PlanId>("claude");
  return (
    <Section title="Use the AI you already pay for" line="Claude, ChatGPT or Gemini, at $0 extra." p={p} narrow={narrow}>
      <Stage p={p} narrow={narrow} value={plan} all={PLANS.map((x) => x.id)} render={(t) => <PlansDemo p={p} narrow={narrow} plan={t} onPick={setPlan} />} />
    </Section>
  );
}

// ------------------------------------------------------------------ 5. change Stella

type ChangeTab = "look" | "feature";

function ChangeDemo({
  p,
  tab,
  undone,
  onUndo,
  onApplied,
}: Look & { tab: ChangeTab; undone: boolean; onUndo: () => void; onApplied: (on: boolean) => void }) {
  const film = useFilm([150, 950, 1900, 2600, 3300]);
  const s = film.stage;
  const applied = !undone && s >= 3;
  useEffect(() => onApplied(applied), [applied]);
  const look = tab === "look";
  const paper = look && applied;
  const size = paper ? 15.5 : 14.5;
  const meta = look ? undefined : (
    <Row gap={16} align="center">
      <Text size={13} weight={600} color={p.ink}>
        Chat
      </Text>
      <Text size={13} color={p.muted}>
        Apps
      </Text>
      {applied ? (
        <Row gap={5} align="center" enter="pop">
          <Icon name="sticky-note" size={13} color={p.ink} />
          <Text size={13} weight={500} color={p.ink}>
            Quick Notes
          </Text>
        </Row>
      ) : null}
    </Row>
  );
  return (
    <Demo film={film} p={p} meta={meta}>
      {s >= 1 ? (
        <You
          p={p}
          size={size}
          enter={entering(film, "pop")}
          text={look ? "Switch to a warm paper theme and make the text a little bigger." : "Add a Quick Notes button to the top bar, next to Apps."}
        />
      ) : null}
      {s === 2 ? <Working icon="wand-sparkles" text="Changing Stella" p={p} /> : null}
      {s >= 4 ? (
        <Her
          p={p}
          size={size}
          background={paper ? p.paperBubble : undefined}
          enter={entering(film, "rise")}
          text={look ? "Done. Paper theme on, text one size up." : "Added. It's in your top bar now."}
        />
      ) : null}
      {s >= 5 ? (
        <Card p={p} enter={entering(film, "rise")} padding={[12, 12, 12, 16]} background={paper ? p.paperCard : undefined} border={paper ? p.paperLine : undefined}>
          <Row width="full" gap={12} align="center">
            <Icon name={undone ? "rotate-ccw" : "circle-check"} size={18} color={undone ? p.muted : p.accent} />
            <Column grow gap={1} minWidth={0}>
              <Text size={14} weight={600} color={p.ink}>
                {look ? "Paper theme, larger text" : "Quick Notes in the top bar"}
              </Text>
              <Text size={12.5} color={p.muted}>
                {undone ? "Undone" : "Changed just now"}
              </Text>
            </Column>
            <Tap padding={[6, 14]} radius="full" background={p.control} hover={p.controlHover} label="Undo" onPress={onUndo}>
              <Text size={13} weight={600} color={p.ink}>
                {undone ? "Re-apply" : "Undo"}
              </Text>
            </Tap>
          </Row>
        </Card>
      ) : null}
    </Demo>
  );
}

function ChangeSection({ p, narrow }: Look) {
  const [tab, setTab] = useState<ChangeTab>("look");
  const [undone, setUndone] = useState<Record<ChangeTab, boolean>>({ look: false, feature: false });
  const [applied, setApplied] = useState(true);
  const paper = tab === "look" && applied;
  return (
    <Section title="Change Stella itself" line="Ask in plain words. Undo anytime." p={p} narrow={narrow}>
      <Stage
        p={p}
        narrow={narrow}
        value={tab}
        onChange={(next) => {
          setTab(next);
          setApplied(!undone[next]);
        }}
        background={paper ? p.paper : undefined}
        tabs={[
          { value: "look", label: "Change the look" },
          { value: "feature", label: "Add a button" },
        ]}
        render={(t, sizer) => (
          <ChangeDemo
            p={p}
            narrow={narrow}
            tab={t}
            undone={sizer ? false : undone[t]}
            onUndo={() => setUndone((u) => ({ ...u, [t]: !u[t] }))}
            onApplied={sizer ? () => undefined : setApplied}
          />
        )}
      />
    </Section>
  );
}

// ------------------------------------------------------------------ your turn

const STARTERS = [
  "Build me a habit tracker",
  "Find the best standing desk under $400",
  "Remind me every weekday at 9 to plan my day",
];

function YourTurn({ p, narrow }: Look) {
  return (
    <Column width="full">
      <Text size={narrow ? 22 : 24} weight={600} color={p.ink}>
        Your turn.
      </Text>
      <Spacer size={16} />
      <Column width="full">
        {STARTERS.map((text, i) => (
          <Column key={text} width="full">
            {i > 0 ? <Divider /> : null}
            <Pressable
              width="full"
              padding={[15, 4]}
              radius={10}
              hoverBackground={p.rowHover}
              label={text}
              onPress={() => {
                stella.send(text).catch(() => undefined);
              }}
            >
              <Row width="full" justify="between" align="center" gap={12}>
                <Text size={16} weight={500} color={p.ink}>
                  {text}
                </Text>
                <Icon name="arrow-right" size={17} color={p.muted} />
              </Row>
            </Pressable>
          </Column>
        ))}
      </Column>
    </Column>
  );
}

// ------------------------------------------------------------------ root

export default function MeetStella() {
  const p = usePalette();
  const { width } = useViewport();
  const narrow = width > 0 && width < 520;
  return (
    <Column width="full" maxWidth={656} gap={narrow ? 48 : 64} padding={[narrow ? 12 : 24, 4, 56, 4]}>
      <Column width="full">
        <Image src={MARK} width={44} height={44} zoomable={false} alt="Stella" />
        <Spacer size={narrow ? 4 : 1} />
        <Text size={narrow ? 34 : 40} weight={700} color={p.ink}>
          Meet Stella
        </Text>
        <Text size={18} color={p.body}>
          You ask. Stella does it.
        </Text>
        <Spacer size={23} />
        <Showcase p={p} narrow={narrow} />
      </Column>
      <AnywhereSection p={p} narrow={narrow} />
      <WatchSection p={p} narrow={narrow} />
      <MemorySection p={p} narrow={narrow} />
      <PlansSection p={p} narrow={narrow} />
      <ChangeSection p={p} narrow={narrow} />
      <YourTurn p={p} narrow={narrow} />
    </Column>
  );
}`;
