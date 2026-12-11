import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useRouterState } from "../../app/route-store";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { Icon } from "../../kit/icons";
import { useViewport } from "../../kit/viewport";
import { useChatColumnEdges } from "../../shell/chat-column-edges";
import { useMinimizedTray } from "../../shell/dock/minimized-tray-store";
import { useTokens } from "../../theme";
import { useTasksSummary } from "../live";
import { useSceneTick, wakeScene } from "../seams";
import type { LookPlace, TopBarParts } from "../types";
import { Sheet } from "./paper";
import { roomFor, SLIP } from "./measures";
import { hearth, Mover } from "./scene";
import { cast, inks } from "./surfaces";
import { FACE, voice } from "./text";

/** Something that hangs: touched, or caught by a breath of wind, it swings a little and settles. */
class Swing {
  readonly mover = new Mover();
  private amp = 0;
  private t = 0;
  constructor(readonly x: number) {}
  kick(amp: number, wait = 0) {
    if (swinging.has(this) && this.t > 0 && this.t < 1.2) return;
    this.amp = amp;
    this.t = -wait;
    swinging.add(this);
  }
  touch(amp: number) {
    wakeScene();
    this.kick(amp);
  }
  step(dt: number) {
    this.t += dt;
    if (this.t < 0) return;
    const fade = Math.exp(-this.t / 1.7);
    if (fade < 0.04) {
      this.mover.to({ rotate: 0 });
      swinging.delete(this);
    } else this.mover.to({ rotate: this.amp * fade * Math.sin(this.t * 2.7) });
  }
}

const hung = new Set<Swing>();
const swinging = new Set<Swing>();
let nextBreath = 6;

function stepSwings(dt: number) {
  nextBreath -= dt;
  if (nextBreath <= 0) {
    nextBreath = 11 + Math.random() * 10;
    for (const swing of hung) swing.kick(0.018 + Math.random() * 0.02, swing.x / 500);
  }
  for (const swing of swinging) swing.step(dt);
}

function useSwing(x: number): Swing {
  const held = useRef<Swing>(null);
  if (!held.current) held.current = new Swing(x);
  const swing = held.current;
  useEffect(() => {
    hung.add(swing);
    return () => {
      hung.delete(swing);
      swinging.delete(swing);
    };
  }, [swing]);
  return swing;
}

/** Whether Stella's mark sits in the stone lantern just now, for the styler, which sees elements but not the window. */
export const stance = { lantern: false };

/** How wide the row of places is when it hangs along the top edge, so the top bar's own things start after it. */
let stripLead = 0;
const leadListeners = new Set<() => void>();
const watchLead = (listener: () => void) => {
  leadListeners.add(listener);
  return () => leadListeners.delete(listener);
};
const setLead = (next: number) => {
  if (next === stripLead) return;
  stripLead = next;
  for (const listener of leadListeners) listener();
};

const DROP = [6, 30, 12, 36, 20];
const CHARM = 34;

/** The height of the old tree's bough over a point `u` along the canopy's own width. */
function boughAt(u: number): number {
  const limb = [[62, 172], [120, 104], [204, 66], [300, 54], [392, 66]] as const;
  if (u <= 62) return 172 + (62 - u) * 0.6;
  for (let i = 1; i < limb.length; i++) {
    const [ax, ay] = limb[i - 1]!;
    const [bx, by] = limb[i]!;
    if (u <= bx) return ay + ((by - ay) * (u - ax)) / (bx - ax);
  }
  return 66;
}

/** The window as the garden is painted in it, and what the margin beside the conversation has room for: the slips abreast, the stone lantern standing clear. Neither while a viewer is open over it. */
function useRoom(count = 4) {
  const edges = useChatColumnEdges();
  const w = useViewport((width) => width);
  const h = useViewport((_, height) => height);
  const chat = useRouterState({ select: (s) => s.location.pathname === "/chat" });
  const viewing = useFileViewer().fileId !== null;
  const staged = useMinimizedTray().activeId !== null;
  const k = Math.max(0.62, Math.min(1.15, Math.min(w / 1400, h / 880)));
  const margin = edges ? edges.left : (w - 800) / 2;
  const open = chat && !viewing && !staged && h >= 640;
  return { w, h, k, margin, hanging: open && margin >= roomFor(count), lantern: open && margin >= 215 * k };
}

type Hung = { children: ReactNode; cord: number; x?: number };

/** A small round of paper on a cord. `bare` hangs the child itself, when it is already a round thing. */
function Charm({ children, cord, x = 0, bare = false }: Hung & { bare?: boolean }) {
  const t = useTokens();
  const ink = inks(t);
  const swing = useSwing(x);
  return (
    <col ref={swing.mover.ref as never} align="center" shrink={false} origin={[0.5, 0]} onHover={(inside) => inside && swing.touch(0.07)}>
      <box w={1.2} h={cord} fill={ink.cord} inert />
      {bare ? (
        children
      ) : (
        <box minW={CHARM + 2} h={CHARM} center radius={CHARM / 2} fill={ink.paper} shadows={cast(ink, t.dark, 2)}>
          <Sheet tone={ink.paper} radius={CHARM / 2} seed={7 + Math.round(x)} rough={1} pooled={ink.line} />
          {children}
        </box>
      )}
    </col>
  );
}

/** The paper window Stella's mark sits behind: lit from within at night and whenever she is at work. */
function Lamp({ children, lit }: { children: ReactNode; lit: boolean }) {
  const t = useTokens();
  const ink = inks(t);
  const tone = lit ? ink.lamplit : ink.paperWarm;
  return (
    <row h={38} minW={38} radius={19} fill={tone} shadows={lit ? [{ x: 0, y: 0, blur: 16, spread: 1, color: `rgba(${ink.glow},0.5)` }] : cast(ink, t.dark, 1)} motion={{ dur: 0.8, bounce: 0 }}>
      <Sheet tone={tone} radius={19} seed={41} rough={1} pooled={lit ? ink.slips[3]![1] : ink.line} />
      {children}
    </row>
  );
}

/** A pale board on two cords, lettered in ink. */
function Board({ children, cord, cords, x = 0 }: Hung & { cords?: [number, number] }) {
  const t = useTokens();
  const ink = inks(t);
  const swing = useSwing(x);
  const [near, far] = cords ?? [cord, cord];
  return (
    <col ref={swing.mover.ref as never} shrink={false} origin={[0.5, 0]} onHover={(inside) => inside && swing.touch(0.03)}>
      <row w="full" h={cord} px={15} justify="between" align="end" inert>
        <box w={1.2} h={near} fill={ink.cord} />
        <box w={1.2} h={far} fill={ink.cord} />
      </row>
      <row h={36} px={5} gap={2} align="center" radius={5} fill={ink.wood} shadows={cast(ink, t.dark, 2)}>
        <Sheet tone={ink.wood} radius={5} seed={53} rough={0.9} pooled={ink.grain} grain={ink.grain} />
        {children}
      </row>
    </col>
  );
}

/** A place as a wish slip tied to the bough: its mark, its name, its own tint. */
function Slip({ place, index, x, top, from }: { place: LookPlace; index: number; x: number; top: number; from: number }) {
  const t = useTokens();
  const ink = inks(t);
  const swing = useSwing(x);
  const [tone, pooled] = ink.slips[index % ink.slips.length]!;
  const on = place.open || place.active;
  return (
    <box ref={swing.mover.ref as never} absolute={{ left: x, top: from }} w={SLIP.w} h={top - from + SLIP.h} origin={[0.5, 0]} onHover={(inside) => inside && swing.touch(0.05)}>
      <box absolute={{ left: SLIP.w / 2 - 0.6, top: 0 }} w={1.2} h={top - from + (on ? 14 : 8)} fill={ink.cord} inert />
      <col
        {...place.button}
        absolute={{ left: 0, top: top - from }}
        w={SLIP.w}
        h={SLIP.h}
        y={on ? 6 : 0}
        motion={{ dur: 0.5, bounce: 0 }}
        pt={23}
        gap={9}
        align="center"
        radius={4}
        fill={tone}
        shadows={cast(ink, t.dark, on ? 3 : 2)}
        hoverGroup
        pressScale={0.97}
        focusRing={{ width: 2, offset: 1, color: t.c.ring, radius: 4 }}
      >
        <Sheet tone={tone} radius={4} seed={31 + index} rough={1.5} pooled={pooled} hole={t.dark ? "#0d1a1c" : "#4f6b48"} hung />
        <Icon icon={place.icon} size={18} strokeWidth={1.6} color={t.c.textStrong} />
        <text size={11.5} weight={500} family={voice.display ? FACE : undefined} color={t.c.textStrong} nowrap inert>
          {place.label}
        </text>
      </col>
    </box>
  );
}

/** The places: wish slips hanging from the old tree's bough where there is room beside the conversation, small paper charms along the top edge where there is not. */
export function Places({ places }: { places: LookPlace[] }) {
  const t = useTokens();
  const ink = inks(t);
  const room = useRoom(places.length);
  const lead = room.hanging ? 0 : places.length * (CHARM + 6) - 4;
  useEffect(() => setLead(lead), [lead]);
  useEffect(() => () => setLead(0), []);
  if (room.hanging) {
    const left = 22 + Math.min(26, (room.margin - roomFor(places.length)) * 0.5);
    return (
      <box absolute={{ left: 0, top: 0 }} raise={3} role="toolbar" label="Places">
        {places.map((place, i) => {
          const x = left + i * SLIP.pitch;
          const from = Math.round(boughAt((x + SLIP.w / 2) / room.k) * room.k);
          return <Slip key={place.id} place={place} index={i} x={x} from={from} top={Math.round(182 * room.k) + DROP[i % DROP.length]!} />;
        })}
      </box>
    );
  }
  return (
    <row fixed absolute={{ left: 12, top: 0 }} gap={4} align="start" role="toolbar" label="Places">
      {places.map((place, i) => {
        const [tone, pooled] = ink.slips[i % ink.slips.length]!;
        return (
          <Charm key={place.id} cord={i % 2 ? 13 : 9} x={12 + i * 40} bare>
            <box {...place.button} title={place.label} titleSide="bottom" w={CHARM + 2} h={CHARM} center radius={CHARM / 2} fill={tone} shadows={cast(ink, t.dark, place.open ? 3 : 2)} hoverGroup pressScale={0.95} focusRing={{ width: 2, offset: 1, color: t.c.ring, radius: CHARM / 2 }}>
              <Sheet tone={tone} radius={CHARM / 2} seed={31 + i} rough={1} pooled={pooled} />
              <Icon icon={place.icon} size={16} strokeWidth={1.65} color={t.c.textStrong} />
            </box>
          </Charm>
        );
      })}
    </row>
  );
}

/**
 * The top bar's things, each given a place in the garden: the bell and the clock hang in the old
 * tree, the AI and the account are lettered on a board under the blossom branch, and Stella's own
 * mark sits in the stone lantern, which burns while she works. Whatever the margin beside the
 * conversation has no room for hangs in one row along the top edge.
 */
export function TopBar({ controls }: TopBarParts) {
  const night = useTokens().dark;
  const room = useRoom();
  const lead = useSyncExternalStore(watchLead, () => stripLead);
  const replying = Boolean(useChatRuntime().conversation.streaming.isStreaming);
  const working = useTasksSummary().running > 0 || replying;
  useEffect(() => {
    hearth.working = working;
    return () => {
      hearth.working = false;
    };
  }, [working]);
  useSceneTick((_, dt) => stepSwings(dt), { fps: 30, idleFps: 0 });
  const { k, w, h } = room;
  stance.lantern = room.lantern;
  const lamp = <Lamp lit={working || night}>{controls.stella}</Lamp>;
  const inLantern = (
    <box fixed absolute={{ left: Math.round(148.5 * k - 19), top: Math.round(h - 229 * k - 19) }}>
      {lamp}
    </box>
  );
  const lettered = (
    <>
      {controls.models}
      {controls.account}
      {controls.settings}
    </>
  );
  const news = (
    <>
      <Charm cord={10} x={lead + 30}>
        {controls.notifications}
      </Charm>
      <Charm cord={15} x={lead + 70}>
        {controls.schedule}
      </Charm>
      <box pt={16}>{controls.update}</box>
    </>
  );
  if (room.hanging) {
    return (
      <row w="full" h="full" align="start" justify="between" pl={20} pr={16} windowDrag>
        <row gap={6} align="start">
          {news}
        </row>
        <Charm cord={10} x={w} bare>
          {controls.window}
        </Charm>
        <box fixed absolute={{ right: 22, top: Math.round(96 * k) }}>
          <Board cord={Math.round(94 * k)} cords={[Math.round(94 * k), Math.round(58 * k)]} x={w - 110}>
            {lettered}
          </Board>
        </box>
        {inLantern}
      </row>
    );
  }
  return (
    <row w="full" h="full" align="start" gap={6} pl={12 + lead + 8} pr={12} windowDrag>
      {news}
      {room.lantern ? (
        inLantern
      ) : (
        <Charm cord={7} x={lead + 110} bare>
          {lamp}
        </Charm>
      )}
      <box grow={1} minW={0} />
      <Board cord={9} x={w - 140}>
        {lettered}
      </Board>
      <Charm cord={10} x={w} bare>
        {controls.window}
      </Charm>
    </row>
  );
}
