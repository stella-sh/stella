import type { LookEntry, LookId } from "./types";

/**
 * The looks that ship with Stella, in try-on order. Each is a folder beside this file whose
 * `index.tsx` default-exports a `LookDefinition`; it loads only when it is first worn or tried.
 */
export const LOOKS: readonly LookEntry[] = [
  { id: "studio", nameKey: "app.looks.names.studio", load: () => import("./studio/index") },
  { id: "horizon", nameKey: "app.looks.names.horizon", load: () => import("./horizon/index") },
  { id: "block-world", nameKey: "app.looks.names.blockWorld", load: () => import("./block-world/index") },
  { id: "sketchbook", nameKey: "app.looks.names.sketchbook", load: () => import("./sketchbook/index") },
  { id: "command-center", nameKey: "app.looks.names.commandCenter", load: () => import("./command-center/index") },
  { id: "cozy-island", nameKey: "app.looks.names.cozyIsland", load: () => import("./cozy-island/index") },
  { id: "spirit-garden", nameKey: "app.looks.names.spiritGarden", load: () => import("./spirit-garden/index") },
];

export const lookEntry = (id: LookId | null | undefined): LookEntry | null => (id ? (LOOKS.find((look) => look.id === id) ?? null) : null);
