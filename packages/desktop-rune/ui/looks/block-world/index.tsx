import type { LookDefinition } from "../types";
import face from "./Jersey10.ttf";
import { Hotbar, HotbarBand, Hud, Signpost, STAGE } from "./hud";
import { Scene } from "./scene/Scene";
import { PALETTE, styler, surfaces, tokens } from "./ui";

/** Block World: Stella as a block game. The chat log runs down one side, the world keeps the other, and the places are a hotbar. */
const look: LookDefinition = {
  id: "block-world",
  modes: ["light", "dark"],
  palette: PALETTE,
  flat: true,
  tokens,
  fonts: { files: [face] },
  styler,
  surfaces,
  Backdrop: Scene,
  EmptyChat: Signpost,
  layout: {
    stage: { maxW: STAGE, mt: 56, h: undefined, selfAlign: "stretch" },
    chat: { maxW: STAGE - 48, composerMaxW: 4000 },
    places: (places) => <Hotbar places={places} />,
    placePanels: { side: "top", align: "center", gap: 14 },
    docks: { bottom: HotbarBand },
    topBar: (parts) => <Hud {...parts} />,
    viewerRect: ({ viewportWidth, floor }) => {
      const width = viewportWidth - STAGE - 24;
      return width >= 440 ? { x: STAGE + 8, y: 64, width, height: Math.min(660, floor - 72) } : undefined;
    },
  },
};

export default look;
