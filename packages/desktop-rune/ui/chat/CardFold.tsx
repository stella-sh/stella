import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { BoxProps } from "../rune";
import { CHAT_GLIDE } from "./glide";

/** Told the id of a card's header just before the card folds open or shut, so the chat holds that header where it was pressed. */
export const ChatFoldContext = createContext<((headerId: string) => void) | null>(null);

type Phase = "closed" | "measuring" | "ready" | "opening" | "open" | "closing";
type Measured = { w: number; h: number };

const NO_SIZE: Measured = { w: 0, h: 0 };

/** The engine stretches a whole row's glide by the square root of its distance past this many points (rune's `WHOLE_REACH`). */
const ROW_REACH = 300;
/** How long a chat row (`arrivesWhole`) takes to grow or shrink by `distance` points. */
const rowGlideDur = (distance: number): number => CHAT_GLIDE.dur * Math.sqrt(Math.max(1, distance / ROW_REACH));
/** By this many of its durations a glide is at rest. */
const LANDED = 2.5;

/**
 * A card in a chat row that folds: its header, and a body behind a press.
 *
 * What is inside a chat row takes its new height at once and only the row glides, so a body that simply mounts is
 * drawn over the messages below until the row has caught up, and one that unmounts leaves a gap. Here the row is given
 * the new height while the card's bottom edge glides there on the row's own spring: the edge box slides up or down
 * and the card inside it slides back by as much, so nothing but the edge moves.
 */
export function CardFold({ id, maxW, radius, header, body, children }: {
  id: string;
  maxW: BoxProps["maxW"];
  radius: number;
  header: (fold: { id: string; open: boolean; toggle: () => void }) => ReactNode;
  body: () => ReactNode;
  /** Draws the card's surface around its contents. */
  children: (contents: ReactNode) => ReactNode;
}) {
  const [phase, setPhase] = useState<Phase>("closed");
  const [bodySize, setBodySize] = useState<Measured>(NO_SIZE);
  const headSize = useRef<Measured>(NO_SIZE);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const hold = useContext(ChatFoldContext);
  const headerId = `card-fold:${id}`;
  const dur = rowGlideDur(bodySize.h);

  const toggle = useCallback(() => {
    const now = phaseRef.current;
    if (now === "closed") return setPhase("measuring");
    if (now === "measuring" || now === "ready") return setPhase("closed");
    hold?.(headerId);
    setPhase(now === "closing" ? "opening" : "closing");
  }, [headerId, hold]);

  useEffect(() => {
    if (phase !== "opening" && phase !== "closing") return;
    const timer = setTimeout(() => setPhase(phase === "opening" ? "open" : "closed"), dur * LANDED * 1000);
    return () => clearTimeout(timer);
  }, [dur, phase]);

  const measured = useCallback((r: Measured) => {
    if (r.h <= 0) return;
    setBodySize((size) => (Math.abs(size.w - r.w) < 0.5 && Math.abs(size.h - r.h) < 0.5 ? size : { w: r.w, h: r.h }));
    if (phaseRef.current === "measuring") setPhase("ready");
  }, []);
  // The body's first layout says the engine has drawn the card shut around it. Opened any sooner, the two changes can
  // land in one frame, and with no shut edge to glide from the card would stand at its full height at once.
  const placed = useCallback(
    (r: Measured) => {
      if (phaseRef.current !== "ready") return measured(r);
      phaseRef.current = "opening";
      hold?.(headerId);
      setPhase("opening");
    },
    [headerId, hold, measured],
  );
  const onCardSize = useCallback((r: Measured) => {
    if (phaseRef.current === "closed" || phaseRef.current === "measuring") headSize.current = { w: r.w, h: r.h };
  }, []);

  const shown = phase !== "closed" && phase !== "measuring";
  const moving = phase === "ready" || phase === "opening" || phase === "closing";
  const shut = phase === "ready" || phase === "closing";
  const head = headSize.current;
  const lift = shut ? bodySize.h : 0;
  const glide = phase === "opening" || phase === "closing" ? { dur, bounce: 0 } : undefined;

  return (
    <col w="full" minW={0} align="start">
      {phase === "measuring" ? (
        <col absolute={{ left: 0, top: 0 }} w="full" maxW={maxW} align="start" hidden inert>
          <col maxW="100%" onSize={measured}>{body()}</col>
        </col>
      ) : null}
      <col
        w={moving ? (shut ? head.w : Math.max(head.w, bodySize.w)) : "fit"}
        h={moving ? head.h + (shut ? 0 : bodySize.h) : undefined}
        maxW={maxW}
        minW={0}
        layout={dur}
        onSize={onCardSize}
      >
        <col shrink={false} clip={radius} y={-lift} motion={glide} instant={!glide}>
          <col y={lift} motion={glide} instant={!glide}>
            {children(
              <>
                {header({ id: headerId, open: phase !== "closed" && phase !== "closing", toggle })}
                {shown ? (
                  <col w={moving ? bodySize.w : undefined} shrink={false} enter="none" onSize={phase === "ready" || phase === "open" ? placed : undefined}>
                    {body()}
                  </col>
                ) : null}
              </>,
            )}
          </col>
        </col>
      </col>
    </col>
  );
}