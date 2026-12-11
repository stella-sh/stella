import type { LookDefinition } from "../types";
import { Backdrop } from "./Backdrop";
import { revisionStore, tintSky } from "./clock";
import { EmptyChat } from "./EmptyChat";
import { Glance } from "./Glance";
import { chromeOf, legibleOf, paletteOf, tokensOf } from "./palette";
import { COMPOSER_INSET, FOOT, plan } from "./plan";
import { stylerOf } from "./rest";
import { Almanac, Places } from "./Strip";
import { surfaces } from "./surfaces";

const look: LookDefinition = {
  id: "horizon",
  get modes() {
    return [tintSky().dark ? "dark" : "light"] as const;
  },
  get palette() {
    const sky = tintSky();
    return { [sky.dark ? "dark" : "light"]: paletteOf(sky) };
  },
  flat: false,
  tokens: tokensOf,
  revision: revisionStore,
  materials: { chrome: chromeOf, legible: legibleOf },
  styler: stylerOf,
  surfaces,
  Backdrop,
  Overlay: Glance,
  EmptyChat,
  get layout() {
    const p = plan();
    return {
      places: (places) => <Places places={places} />,
      placePanels: { side: "top", align: "start", gap: 14 },
      topBar: (parts) => <Almanac {...parts} />,
      topBarFrame: { absolute: { left: 0, top: 0, right: 0, bottom: 0 } },
      viewerRect: (room) => (plan().wide ? { x: plan().field, y: room.topbar + 10, width: Math.min(760, room.viewportWidth - plan().field - 28), height: room.floor - room.topbar - 18 } : null),
      stage: p.wide ? { maxW: p.column + COMPOSER_INSET * 2 } : { h: undefined, selfAlign: "stretch", mb: FOOT },
      chat: p.wide ? { maxW: p.column + COMPOSER_INSET, composerMaxW: p.column, railClearance: false } : { railClearance: false },
    } satisfies LookDefinition["layout"];
  },
};
export default look;
