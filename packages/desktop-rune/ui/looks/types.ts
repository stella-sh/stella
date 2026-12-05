import type { ComponentType, ReactNode } from "react";
import type { ThemeColors } from "@stella/theme";
import type { BoxProps } from "../rune";
import type { Tokens } from "../theme/tokens";
import type { IconData } from "../kit/icons";

export type LookId = string;
export type LookMode = "light" | "dark";

export type ElementStyler = (type: string, props: Record<string, unknown>) => void;

export type SurfaceSlot =
  | "topbar.capsule"
  | "topbar.button"
  | "topbar.stella"
  | "rail"
  | "composer"
  | "composer.control"
  | "chip"
  | "bubble.user"
  | "bubble.assistant"
  | "menu"
  | "popover"
  | "dialog"
  | "menu.item"
  | "toast"
  | "toast.region"
  | "button"
  | "chat.day"
  | "file.pill"
  | "pill";

export type SurfaceFrame = {
  props?: BoxProps;
  under?: ReactNode;
  over?: ReactNode;
  content?: ReactNode;
};

export type SurfaceContext = {
  t: Tokens;
  variant?: string;
  as: "col" | "row" | "box";
  about?: SurfaceAbout;
};

export type SurfaceAbout = { id?: string; at?: number; name?: string; detail?: string; last?: boolean };

export type SurfaceStyler = (props: BoxProps, ctx: SurfaceContext) => SurfaceFrame | null | undefined;

export type TopBarParts = {
  start: ReactNode;
  center: ReactNode;
  end: ReactNode;
  controls: { notifications: ReactNode; schedule: ReactNode; update: ReactNode; stella: ReactNode; models: ReactNode; account: ReactNode; settings: ReactNode | null; window: ReactNode };
};

export type LookPlace = {
  id: string;
  label: string;
  icon: IconData;
  open: boolean;
  active: boolean;
  button: BoxProps;
};

export type ViewerFrame = { top?: number; start?: number; end?: number; bottom?: number; bay?: boolean };

export type MaterialSlot = "chrome" | "legible" | "menu" | "dialog" | "composerShell" | "panel" | "previewCard" | "pill";

export type LookFonts = {
  files: string[];
  sans?: string;
  mono?: string;
};

export type LookDefinition = {
  id: LookId;
  modes: readonly LookMode[];
  palette?: Partial<Record<LookMode, ThemeColors>>;
  flat?: boolean;
  tokens?: (t: Tokens) => Tokens;
  revision?: { subscribe: (listener: () => void) => () => void; get: () => number };
  fonts?: LookFonts;
  materials?: { [K in MaterialSlot]?: <M>(t: Tokens, base: M) => M };
  styler?: (t: Tokens) => ElementStyler;
  surfaces?: Partial<Record<SurfaceSlot, SurfaceStyler>>;
  Backdrop?: ComponentType;
  Overlay?: ComponentType;
  Dock?: ComponentType;
  EmptyChat?: ComponentType;
  layout?: {
    rail?: "floating" | "hidden";
    topBar?: (parts: TopBarParts) => ReactNode;
    topBarFrame?: BoxProps;
    places?: (places: LookPlace[]) => ReactNode;
    viewerFrame?: ViewerFrame | ((viewportWidth: number, viewportHeight: number) => ViewerFrame);
    placePanels?: { side?: "left" | "right" | "top" | "bottom"; align?: "start" | "center" | "end"; gap?: number };
    chat?: { maxW?: number; composerMaxW?: number; composerPadX?: number; align?: "center" | "start"; composer?: "pill" | "box"; composerGround?: BoxProps; railClearance?: boolean };
    viewerRect?: (room: { viewportWidth: number; viewportHeight: number; topbar: number; floor: number }) => { x: number; y: number; width: number; height: number } | null | undefined;
    docks?: { end?: ComponentType; top?: ComponentType; bottom?: ComponentType };
    stage?: BoxProps;
  };
};

export type LookEntry = {
  id: LookId;
  nameKey: string;
  load: () => PromiseLike<{ default: LookDefinition }>;
};
