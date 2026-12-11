import type { ComponentType } from "react";
import { AnimeSkin } from "./AnimeSkin";
import { PaperSkin, PlainSkin, TangerineSkin } from "./ChatLooks";
import type { SkinProps } from "./content";
import { CrayonSkin } from "./CrayonSkin";
import { PenRealSkin, PenSkin, PetSkin, PinSkin } from "./FeatureSkins";
import type { FontSet } from "./kit";
import {
  BlockWorldLookSkin,
  CommandCenterLookSkin,
  CozyIslandLookSkin,
  HorizonLookSkin,
  SketchbookLookSkin,
  SpiritGardenLookSkin,
} from "./OnboardingLooks";
import { PlatformerSkin } from "./PlatformerSkin";

export { loadFonts } from "./kit";
export type { SkinProps } from "./content";

export type Look =
  | { kind: "drawn"; Skin: ComponentType<SkinProps>; fonts: readonly FontSet[]; warm?: (w: number, h: number) => void }
  | { kind: "fluid"; Skin: ComponentType; fonts: readonly FontSet[] };

export const START: Look = { kind: "drawn", Skin: PlainSkin, fonts: ["manrope"] };

export const LOOKS: Record<string, Look> = {
  horizon: { kind: "drawn", Skin: HorizonLookSkin, fonts: ["manrope"] },
  blockWorld: { kind: "drawn", Skin: BlockWorldLookSkin, fonts: ["manrope", "jersey"] },
  sketchbook: { kind: "drawn", Skin: SketchbookLookSkin, fonts: ["sketch"] },
  cozyIsland: { kind: "drawn", Skin: CozyIslandLookSkin, fonts: ["island"] },
  spiritGarden: { kind: "drawn", Skin: SpiritGardenLookSkin, fonts: ["kiwi"] },
  commandCenter: { kind: "drawn", Skin: CommandCenterLookSkin, fonts: ["ops"] },
  tangerine: { kind: "drawn", Skin: TangerineSkin, fonts: ["manrope"] },
  paper: { kind: "drawn", Skin: PaperSkin, fonts: ["manrope"] },
  pin: { kind: "drawn", Skin: PinSkin, fonts: ["manrope", "serif"] },
  pet: { kind: "drawn", Skin: PetSkin, fonts: ["manrope"] },
  pen: { kind: "drawn", Skin: PenSkin, fonts: ["manrope", "kid"] },
  penReal: { kind: "drawn", Skin: PenRealSkin, fonts: ["manrope"] },
  crayon: { kind: "drawn", Skin: CrayonSkin, fonts: ["kid"] },
  anime: { kind: "drawn", Skin: AnimeSkin, fonts: ["dela", "comic", "bangers"] },
  platformer: { kind: "drawn", Skin: PlatformerSkin, fonts: ["press"] },
};
