import { memo, useEffect, useState, type ReactNode } from "react";
import { useLocale, useT } from "@/shared/i18n";
import { DemoAssistantBubble, DemoComposer, DemoStage, DemoUserBubble, STAGE_PAD, demoReplyText, useDemoLoop, useReducedMotion } from "@/features/tips/tip-demo";
import { Segmented } from "../../kit";
import type { Loop } from "../../../host/rune-jsx/props";
import { font, fontSize, radius, useTokens } from "../../theme";

export type ChangeSize = "small" | "moderate" | "large";
const SIZES: readonly ChangeSize[] = ["small", "moderate", "large"];
const STAGE_H = 300;
const K = "global.selfModTip.demo";

type Frame = { text: string; sent: string | null; sentAt: number; changed: boolean; changedAt: number; swiped: boolean };
const EMPTY: Frame = { text: "", sent: null, sentAt: 0, changed: false, changedAt: 0, swiped: false };

const WIGGLE: Loop = {
  kind: "sequence",
  period: 0.9,
  origin: [0.5, 0.9],
  frames: [
    { at: 0, y: 0, rotate: 0, scale: 1 },
    { at: 0.22, y: -6, rotate: -0.28, scale: 1.22 },
    { at: 0.45, y: 0, rotate: 0, scale: 1 },
    { at: 0.68, y: -3, rotate: 0.28, scale: 1.1 },
    { at: 1, y: 0, rotate: 0, scale: 1 },
  ],
};

// The website's stays (stella.sh "Changes itself"): name, price a night, and a sky for the card's photo.
const STAYS = [
  { name: "Casa Alfama", price: "€184", sky: ["#f6a35c", "#c8577a"] },
  { name: "Bairro Loft", price: "€152", sky: ["#5aa9e6", "#3d5a99"] },
  { name: "LX Rooftop", price: "€139", sky: ["#f2c36b", "#e07a4f"] },
] as const;

// A departures board is drawn the same in light and dark, like the real thing.
const BOARD = { panel: "#0e0f12", tile: "#1c1d22", seam: "#0a0a0c", amber: "#f5b544", text: "#ecebe6", dim: "#b88a3a" } as const;
const FLAPS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const COLS = [12, 11, 5] as const;
const TILE_W = 11;
const TILE_GAP = 1.5;
const TILE_H = 18;
const FLAP_MS = 45;
const settleAt = (row: number, col: number) => 160 + row * 130 + col * 24;
const BOARD_MS = settleAt(2, COLS[0] + COLS[1] + COLS[2] + 2) + 80;

const cells = (text: string, n: number, locale: string) => {
  const chars = Array.from(text.toLocaleUpperCase(locale)).slice(0, n);
  while (chars.length < n) chars.push(" ");
  return chars;
};

function DepartureBoard({ rows, startedAt, reduced }: { rows: readonly [string, string, string][]; startedAt: number; reduced: boolean }) {
  const locale = useLocale();
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (reduced) return;
    const timer = setInterval(() => {
      const at = performance.now();
      setNow(at);
      if (at - startedAt > BOARD_MS) clearInterval(timer);
    }, FLAP_MS);
    return () => clearInterval(timer);
  }, [reduced, startedAt]);
  const elapsed = reduced ? Infinity : now - startedAt;
  return (
    <col id="self-mod-tip-board" absolute={{ left: STAGE_PAD, right: STAGE_PAD, top: STAGE_PAD }} pad={8} gap={5} radius={radius.lg} fill={BOARD.panel} align="center" enter={{ opacity: 0, y: -10, dur: 0.3, bounce: 0 }}>
      {rows.map((row, r) => {
        const line = [...cells(row[0], COLS[0], locale), " ", ...cells(row[1], COLS[1], locale), " ", ...cells(row[2], COLS[2], locale)];
        return (
          <row key={r} gap={TILE_GAP}>
            {line.map((ch, i) => {
              const settled = elapsed >= settleAt(r, i);
              const shown = ch === " " || settled ? ch : FLAPS[(Math.floor(elapsed / FLAP_MS) + i * 7 + r * 3) % FLAPS.length]!;
              const color = i < COLS[0] ? BOARD.text : i <= COLS[0] + COLS[1] ? BOARD.amber : BOARD.dim;
              return (
                <box key={i} w={TILE_W} h={TILE_H} radius={radius.xs} fill={BOARD.tile} center clip={radius.xs}>
                  <box absolute={{ left: 0, right: 0, top: TILE_H / 2 - 0.5 }} h={1} fill={BOARD.seam} />
                  <text size={fontSize.xs} lineHeight={TILE_H} weight={600} family={font.mono} color={color}>
                    {shown === " " ? "\u00a0" : shown}
                  </text>
                </box>
              );
            })}
          </row>
        );
      })}
    </col>
  );
}

function StayCard({ stay, perNight }: { stay: (typeof STAYS)[number]; perNight: string }) {
  const tokens = useTokens();
  return (
    <col w="full" h="full" pad={6} gap={6} radius={radius["3xl"]} fill={tokens.c.card} border={tokens.c.border} shadows={tokens.shadow.md}>
      <box w="full" h={58} radius={radius["2xl"]} gradient={{ angle: 160, stops: [[0, stay.sky[0]], [1, stay.sky[1]]] }} />
      <col px={6} pb={2}>
        <text size={fontSize.md} lineHeight={18} weight={600} color={tokens.c.textStrong} nowrap truncate>
          {stay.name}
        </text>
        <text size={fontSize.sm} lineHeight={16} color={tokens.c.mutedForeground} nowrap truncate>
          {perNight}
        </text>
      </col>
    </col>
  );
}

/**
 * Three changes people ask Stella to make to herself, small to large (stella.sh's "Changes itself"): each typed in
 * Stella's own composer and sent, then the change appears in place. Under reduced motion each rests on its last frame.
 */
export const SelfModDemo = memo(function SelfModDemo() {
  const t = useT();
  const tokens = useTokens();
  const reduced = useReducedMotion();
  const prompts = { small: t(`${K}.small`), moderate: t(`${K}.moderate`), large: t(`${K}.large`) };
  const [size, setSize] = useState<ChangeSize>("small");
  const [run, setRun] = useState(0);
  const [frame, setFrame] = useState<Frame>(EMPTY);
  const prompt = prompts[size];

  useDemoLoop(
    `${size}:${run}:${prompt}`,
    reduced,
    async ({ wait, live, type }) => {
      const put = (patch: Partial<Frame>) => {
        if (live()) setFrame((prev) => ({ ...prev, ...patch }));
      };
      put(EMPTY);
      await wait(700);
      await type("", prompt, (text) => put({ text }));
      await wait(450);
      put({ text: "", sent: prompt, sentAt: performance.now() });
      await wait(950);
      put({ changed: true, changedAt: performance.now() });
      if (size === "moderate") {
        await wait(1300);
        put({ swiped: true });
        await wait(2000);
      } else {
        await wait(size === "large" ? 3000 : 2600);
      }
      if (live()) setSize((prev) => SIZES[(SIZES.indexOf(prev) + 1) % SIZES.length]!);
    },
    () => setFrame({ ...EMPTY, sent: prompt, sentAt: run, changed: true, changedAt: 0 }),
  );

  const reply = demoReplyText(tokens);
  const perNight = (price: string) => t(`${K}.perNight`, { price });
  const choose = (next: ChangeSize) => {
    setSize(next);
    setRun((n) => n + 1);
  };

  let context: ReactNode;
  if (size === "small") {
    context = (
      <DemoAssistantBubble>
        <row align="center" gap={6}>
          <text {...reply} shrink minW={0}>
            {t(`${K}.booked`)}
          </text>
          <box key={frame.changed ? "moving" : "still"} {...(frame.changed && !reduced ? { loop: WIGGLE } : {})}>
            <text {...reply}>🎉</text>
          </box>
        </row>
      </DemoAssistantBubble>
    );
  } else if (size === "moderate" && frame.changed) {
    context = (
      <row w="full" justify="start" exit="none">
        <box key="cards" w={220} h={124} enter={{ opacity: 0, scale: 0.94, dur: 0.3, bounce: 0 }}>
          <box absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} scale={frame.swiped ? 1 : 0.94} y={frame.swiped ? 0 : 7} opacity={frame.swiped ? 1 : 0.7} motion={{ dur: 0.35, bounce: 0 }}>
            <StayCard stay={STAYS[1]} perNight={perNight(STAYS[1].price)} />
          </box>
          <box absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} x={frame.swiped ? 260 : 0} rotate={frame.swiped ? 0.32 : 0} opacity={frame.swiped ? 0 : 1} motion={{ dur: 0.45, bounce: 0 }}>
            <StayCard stay={STAYS[0]} perNight={perNight(STAYS[0].price)} />
          </box>
        </box>
      </row>
    );
  } else if (size === "moderate") {
    context = (
      <DemoAssistantBubble>
        <text {...reply}>{t(`${K}.places`)}</text>
        {STAYS.map((stay) => (
          <text key={stay.name} {...reply}>
            {`${stay.name} · ${perNight(stay.price)}`}
          </text>
        ))}
      </DemoAssistantBubble>
    );
  } else {
    // The large change needs no reply above it: the board itself appears at the top of the window.
    context = null;
  }

  const board: [string, string, string][] = [
    [t(`${K}.board.stay`), t(`${K}.board.shortlisted`), "€184"],
    [t(`${K}.board.dinner`), t(`${K}.board.booked`), "21:00"],
    [t(`${K}.board.flights`), t(`${K}.board.watching`), "€212"],
  ];

  return (
    <col w="full" gap={12} align="center">
      <Segmented
        id="self-mod-tip-sizes"
        role="tablist"
        size="sm"
        label={t("global.selfModTip.title")}
        value={size}
        onValueChange={choose}
        items={SIZES.map((value) => ({ value, label: t(`global.selfModTip.sizes.${value}`) }))}
      />
      <DemoStage id="self-mod-tip-demo" label={prompt} h={STAGE_H}>
        {size === "large" && frame.changed ? <DepartureBoard key={frame.changedAt} rows={board} startedAt={frame.changedAt} reduced={reduced} /> : null}
        <col w="full" grow={1} minH={0} justify="end" gap={10} pb={14}>
          <box key={size} w="full" enter={{ opacity: 0, dur: 0.2 }} exit="none">
            {context}
          </box>
          {frame.sent ? <DemoUserBubble key={frame.sentAt} text={frame.sent} reduced={reduced} /> : null}
        </col>
        <DemoComposer id="self-mod-tip-demo-input" text={frame.text} texts={SIZES.map((value) => prompts[value])} />
      </DemoStage>
    </col>
  );
});