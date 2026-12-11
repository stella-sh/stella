import { memo, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { getPlatform } from "@/platform/desktop/platform";
import { useLocale, useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { ACTIVITY_SCALE, ActivityScaleScope, type ActivityScale } from "../../shell/workspace/activity-rows";
import { WorkspaceSections } from "../../shell/workspace/WorkspaceSections";
import { useTokens } from "../../theme/ThemeProvider";
import { useMinute, useTasksSummary } from "../live";
import { useLookText } from "../seams";
import type { LookPlace, TopBarParts } from "../types";
import { hand } from "./scene/hand";
import { cropped, makeCanvas, makePalette, paintModel, PX, sizeOf, trace, type Art } from "./scene/iso";
import { makeIslet } from "./scene/land";
import { hard, LABEL, mats, PIXEL, Plate, TITLE, type Mats } from "./ui";
import { WORDS } from "./words";

/** The window is wide enough for the world to have its own side: the hotbar and the tasks sit over it. */
export const WIDE = 1124;
export const STAGE = 792;
const SLOT = 48;
const snap = (v: number) => Math.round(v / PX) * PX;
/** Where the world's own side is centred, the island with it. */
export const worldCentre = (W: number) => snap(Math.max(W - 344, W / 2));

const INK: Record<string, string> = { k: "#1c1824", W: "#9a6a3a", w: "#c08a4c", D: "#6b4424", y: "#f8dc6a", Y: "#e6b33c", o: "#b07a1c", g: "#8fdc6a", G: "#3f9f38", b: "#9fd8f4", B: "#4f9fd8", r: "#f4a090", R: "#d9564a", c: "#bfe6f7", h: "#ffffff", s: "#d8d4ca", S: "#a19c90" };

const ICONS: Record<string, string[]> = {
  files: ["................", ".kkkkkkkkkkkkkk.", "kwwwwwwwwwwwwwwk", "kwWWWWWWWWWWWWDk", "kwWWWWWWWWWWWWDk", "kWWWWWWWWWWWWWDk", "kkkkkkkyykkkkkkk", "kDDDDDkyYkDDDDDk", "kkkkkkkYokkkkkkk", "kwWWWWWkkWWWWWDk", "kwWWWWWWWWWWWWDk", "kWWWWWWWWWWWWWDk", "kWWWWWWWWWWWWWDk", "kDDDDDDDDDDDDDDk", ".kkkkkkkkkkkkkk.", "................"],
  apps: ["kkkkkkk..kkkkkkk", "kgggggk..kyyyyyk", "kgGGGGk..kyYYYYk", "kgGGGGk..kyYYYYk", "kgGGGGk..kyYYYYk", "kgGGGGk..kyYYYYk", "kkkkkkk..kkkkkkk", "................", "................", "kkkkkkk..kkkkkkk", "kbbbbbk..krrrrrk", "kbBBBBk..krRRRRk", "kbBBBBk..krRRRRk", "kbBBBBk..krRRRRk", "kbBBBBk..krRRRRk", "kkkkkkk..kkkkkkk"],
  stella: [".......kk.......", "......kyyk......", "......kyyk......", ".....kyyYYk.....", ".....kyhYYk.....", "...kkkyyYYkkk...", ".kkyyyyyYYYYYkk.", "kyyhyyyyYYYYYYok", "kyyyyyYYYYYYYook", ".kkYYYYYYYYYokk.", "...kkkYYYYkkk...", ".....kYYYok.....", ".....kYYook.....", "......kYok......", "......kook......", ".......kk......."],
  search: ["....kkkkk.......", "..kkssssskk.....", ".ksscccccssk....", ".kschhccccSk....", "kschcccccccSk...", "ksccccccccbSk...", "kscccccccbbSk...", "ksccccccbbbSk...", "kscccccbbbbSk...", ".kscccbbbbSk....", ".ksScbbbbSSWk...", "..kkSSSSSkDwWk..", "....kkkkk.kDwWk.", "...........kDwWk", "............kDwk", ".............kk."],
};

function pixelArt(rows: string[]): Art {
  const tall = rows.length;
  const wide = rows[0]!.length;
  const buffer = new Int32Array(wide * tall);
  rows.forEach((row, y) => {
    for (let x = 0; x < wide; x++) {
      const ink = INK[row[x]!];
      if (ink) buffer[y * wide + x] = parseInt(ink.slice(1), 16) + 1;
    }
  });
  return { w: wide * PX, h: tall * PX, paths: trace(buffer, wide, tall) };
}
const ITEMS = new Map(Object.entries(ICONS).map(([id, rows]) => [id, pixelArt(rows)]));

function Picture({ art, size }: { art: Art; size?: number }) {
  return <vector noLook inert w={size ?? art.w} h={size ?? art.h} viewBox={[art.w, art.h]} paths={art.paths} shrink={false} />;
}

/** The plate an item's name shows on while its slot is under the pointer. */
function NameTag({ m, children }: { m: Mats; children: string }) {
  return (
    <col noLook inert absolute={{ left: -40, right: -40, bottom: SLOT + 6 }} align="center" hoverOpacity={[0, 1]}>
      <row noLook px={8} h={24} align="center" fill={m.tag} border={m.stone.edge} borderWidth={2}>
        <text noLook family={PIXEL} size={LABEL} lineHeight={LABEL} color="#ffffff" nowrap>
          {children}
        </text>
      </row>
    </col>
  );
}

function Slot({ place, m }: { place: LookPlace; m: Mats }) {
  const art = ITEMS.get(place.id);
  const lit = place.open || place.active;
  return (
    <box {...place.button} noLook w={SLOT} h={SLOT} center shrink={false} hoverGroup pressScale={0.92} pressMotion={{ down: { dur: 0.04 }, up: { dur: 0.08 } }} focusRing={{ width: 2, offset: 0, color: m.gold.face, radius: 0 }}>
      <Plate m={m.socket} shade={m.shadow} glint={m.glint} sunk hover lift={0} />
      {lit ? <box noLook inert absolute={{ left: -2, top: -2, right: -2, bottom: -2 }} border="#ffffff" borderWidth={4} shadows={[hard(0, 0, m.stone.edge)]} /> : null}
      {art ? <Picture art={art} /> : <Icon icon={place.icon} size={22} color={m.ink} />}
      {place.open ? null : <NameTag m={m}>{place.label}</NameTag>}
    </box>
  );
}

function HandSlot({ m, label }: { m: Mats; label: string }) {
  const held = useSyncExternalStore(hand.subscribe, hand.get);
  return (
    <box noLook w={SLOT} h={SLOT} center shrink={false} hoverGroup label={label}>
      <Plate m={m.socket} shade={m.shadow} glint={m.glint} sunk lift={0} />
      {held.art ? <Picture art={held.art} /> : null}
      <NameTag m={m}>{label}</NameTag>
    </box>
  );
}

/** The places as a hotbar of inventory slots, and the slot for the block in hand beside them. */
export function Hotbar({ places }: { places: LookPlace[] }) {
  const t = useTokens();
  const words = useLookText(WORDS);
  const m = mats(t);
  const W = useViewport((w) => Math.round(w));
  const H = useViewport((_, h) => Math.round(h));
  const width = (places.length + 1) * SLOT + places.length * 4 + 8 + 16;
  const centre = W >= WIDE ? Math.max(worldCentre(W), STAGE + 32 + width / 2) : W / 2;
  const left = snap(centre - width / 2);
  const bottom = W >= WIDE ? 12 : 8;
  hand.target = { x: left + width - 8 - SLOT / 2, y: H - bottom - 8 - SLOT / 2 };
  return (
    <row noLook id="bw-hotbar" role="toolbar" fixed absolute={{ left, bottom }} h={SLOT + 16} pad={8} gap={4} align="center" raise={3} noWindowDrag>
      <Plate m={m.stone} shade={m.shadow} glint={m.glint} lift={4} />
      {places.map((place) => (
        <Slot key={place.id} place={place} m={m} />
      ))}
      <box noLook inert w={2} h={SLOT - 16} mx={3} fill={m.stone.lo} />
      <HandSlot m={m} label={words.hand} />
    </row>
  );
}

/** Room under the chat for the hotbar when the window has no side for the world. */
export function HotbarBand() {
  const W = useViewport((w) => Math.round(w));
  return W >= WIDE ? null : <box noLook inert w="full" h={SLOT + 28} shrink={false} />;
}

/** A group of the top bar's own controls set in one stone plate. */
function Key({ m, children, px = 4 }: { m: Mats; children: ReactNode; px?: number }) {
  return (
    <row noLook h={40} px={px} gap={2} align="center" shrink={false} noWindowDrag>
      <Plate m={m.stone} shade={m.shadow} glint={m.glint} lift={4} />
      {children}
    </row>
  );
}

const QUEST_SCALE: ActivityScale = { ...ACTIVITY_SCALE.compact, title: 13, meta: 11.5, label: 11.5, step: 12, icon: 14, iconBox: 16, rowPy: 5, rowPx: 8, rowGap: 9, radius: 0, chevron: 22, chevronIcon: 12, sectionMt: 6, sectionMb: 2, pad: { top: 0, x: 4, bottom: 4 } };

/** What Stella is working on, pinned to the corner as a game pins its objectives: Activity's own rows. */
const Quests = memo(function Quests({ m }: { m: Mats }) {
  const words = useLookText(WORDS);
  const { running, any } = useTasksSummary();
  if (!any) return null;
  return (
    <col noLook id="bw-quests" fixed absolute={{ right: 16, top: 64 }} w={288} maxH={360} pad={6} raise={3} noWindowDrag>
      <Plate m={m.stone} shade={m.shadow} glint={m.glint} lift={4} />
      <row noLook h={28} px={8} align="center" justify="between">
        <text noLook family={PIXEL} size={LABEL} lineHeight={LABEL} color={m.ink}>
          {words.tasks}
        </text>
        {running > 0 ? (
          <row noLook h={20} minW={20} px={5} center fill={m.gold.face} border={m.gold.edge} borderWidth={2}>
            <text noLook family={PIXEL} size={LABEL} lineHeight={LABEL} color={m.gold.edge}>
              {String(running)}
            </text>
          </row>
        ) : null}
      </row>
      <col w="full" minW={0} minH={0} scrollY>
        <>
          <ActivityScaleScope scale={QUEST_SCALE}>
            <WorkspaceSections variant="overview" searchMode="quick" focus="progress" />
          </ActivityScaleScope>
        </>
      </col>
    </col>
  );
});

function Clock({ m }: { m: Mats }) {
  const now = useMinute();
  const locale = useLocale();
  const time = useMemo(() => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(now), [locale, now]);
  return (
    <text noLook inert family={PIXEL} size={LABEL} lineHeight={LABEL} color={m.ink} nowrap px={6}>
      {time}
    </text>
  );
}

/** The top bar as a game's HUD: Stella and the day's clock in one corner, the menu buttons in the other, tasks pinned beneath. */
export function Hud({ controls }: TopBarParts) {
  const t = useTokens();
  const m = mats(t);
  const W = useViewport((w) => Math.round(w));
  const mac = getPlatform() === "darwin";
  return (
    <row noLook w="full" h="full" align="center" justify="between" px={16} gap={8} windowDrag>
      <row noLook gap={6} align="center" shrink={false} windowDrag>
        {mac ? controls.window : null}
        {controls.stella}
        <Key m={m}>
          {controls.notifications}
          {controls.schedule}
          {W >= 720 ? <Clock m={m} /> : null}
        </Key>
        {controls.update}
      </row>
      <row noLook gap={6} align="center" shrink={false} windowDrag>
        <Key m={m}>{controls.models}</Key>
        <Key m={m}>
          {controls.account}
          {controls.settings}
        </Key>
        {mac ? null : controls.window}
      </row>
      {W >= WIDE ? <Quests m={m} /> : null}
    </row>
  );
}

/** The empty chat: a signpost on an islet of its own. */
export function Signpost() {
  const t = useTokens();
  const say = useT();
  const words = useLookText(WORDS);
  const m = mats(t);
  const islet = useMemo(() => {
    const model = makeIslet(3, 2.2, true);
    const { wide, tall } = sizeOf(model);
    const canvas = makeCanvas(wide, tall);
    paintModel(model, makePalette(t.dark, 1), canvas, { night: t.dark });
    return cropped(canvas);
  }, [t.dark]);
  return (
    <col noLook inert align="center" py={24} px={20} w="full">
      <col noLook align="center" px={22} py={12} minW={220} maxW="100%">
        <Plate m={m.wood} shade={m.shadow} glint={m.glint} grain="planks" />
        <text noLook family={PIXEL} size={TITLE} lineHeight={TITLE} weight={400} color="#fff3dc" textAlign="center" shadow={[2, 2, m.wood.edge]}>
          {say("app.chat.timeline.empty")}
        </text>
      </col>
      <col noLook align="center" px={12} py={6} mt={-2}>
        <Plate m={m.wood} shade={m.shadow} glint={m.glint} lift={0} />
        <text noLook family={PIXEL} size={LABEL} lineHeight={LABEL} weight={400} color="#ffe9c4" textAlign="center">
          {words.hint}
        </text>
      </col>
      <box noLook w={12} h={40} fill={m.wood.lo} border={m.wood.edge} borderWidth={2} mt={-2} raise />
      <box noLook mt={-34}>
        <Picture art={islet} />
      </box>
    </col>
  );
}
