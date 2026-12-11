import type { ComponentType, ReactNode } from "react";
import type { ThemeColors } from "@stella/theme";
import type { BoxProps } from "../rune";
import type { Tokens } from "../theme/tokens";
import type { IconData } from "../kit/icons";

/**
 * A look: a whole redesign of Stella that ships inside the app and applies in place, with no AI
 * call and no restart. It is ordinary interface code under `ui/looks/<id>/`, loaded only while it
 * is worn. A look frames and arranges; the app supplies the parts, so everything Stella does stays
 * reachable under every look. README.md beside this file is the author's guide.
 */
export type LookId = string;
export type LookMode = "light" | "dark";

/** A plain-props styler for every element of the app's own tree (`host/reconciler.ts setElementStyler`). */
export type ElementStyler = (type: string, props: Record<string, unknown>) => void;

/**
 * The surfaces a look can redraw. Each is one box of the standard interface (`<Surface slot>`); a
 * look restates its props and adds drawing under and over its content. The box itself and what is
 * in it stay the same elements, so putting a look on or taking it off never resets what the user
 * was doing (a draft, the caret, scroll, an open menu).
 */
export type SurfaceSlot =
  /** A top-bar group of controls (`variant`: "start" | "end" | "window"). */
  | "topbar.capsule"
  /** One of the top bar's buttons (`about.id` is the button's id: "notification-bell", "topbar-schedule-button", "work-models-button", "shell-settings-menu-trigger", "shell-topbar-account-signin", "shell-topbar-account-settings"). */
  | "topbar.button"
  /** The Stella mark's bubble at the top centre. */
  | "topbar.stella"
  /** The floating places rail (Files, Apps, Browser, Email, Search). */
  | "rail"
  /** The composer's shell. */
  | "composer"
  /** A round control beside or inside the composer (`variant`: "add" | "send" | "tool" | "scroll"). */
  | "composer.control"
  /** A starter suggestion above the composer. */
  | "chip"
  /** The user's message bubble. */
  | "bubble.user"
  /** Stella's reply bubble. */
  | "bubble.assistant"
  /** A menu's panel. */
  | "menu"
  /** A popover's panel (AI picker, notifications, schedule, Activity). */
  | "popover"
  /** A dialog's sheet. */
  | "dialog"
  /** A menu's row (`variant`: "default" | "destructive"). */
  | "menu.item"
  /** A toast (`variant`: "default" | "success" | "error" | "loading"). */
  | "toast"
  /** The stack the toasts sit in. */
  | "toast.region"
  /** A kit button (`variant`: the button's own variant). */
  | "button"
  /** The date line between messages of different times (`about.at` is the time, `about.name` the line as Stella words it). */
  | "chat.day"
  /** A file's pill in a message (`about.id` is its kind: "markdown", "text", "image"…, `about.name` its name). */
  | "file.pill"
  /** A pill button (`variant`: "default" | "primary" | "danger" | "active"). */
  | "pill";

/** What a look returns for a surface. */
export type SurfaceFrame = {
  /** Props laid over the standard ones (`undefined` removes one, e.g. `fx: undefined` drops the glass). */
  props?: BoxProps;
  /** Drawn inside the box before its content (a painted ground, a paper texture). Position it `absolute`. */
  under?: ReactNode;
  /** Drawn inside the box after its content (corner brackets, a name tag, tape). Position it `absolute`; `inert` unless it takes presses. */
  over?: ReactNode;
  /** Drawn in place of the box's own content (a look's own glyph and label on a top-bar button). Only for a surface whose content holds no state. */
  content?: ReactNode;
};

export type SurfaceContext = {
  t: Tokens;
  /** Which of the slot's kinds this is. */
  variant?: string;
  /** The element the standard interface draws this surface with. */
  as: "col" | "row" | "box";
  /** What the surface holds, where the standard interface knows it (a message's bubble). */
  about?: SurfaceAbout;
};

/** The thing a surface frames: its stable id, when it was made (ms since the epoch), its name or label where it has one (and what it says beneath, for a toast), and for a message bubble whether it is the conversation's newest message. */
export type SurfaceAbout = { id?: string; at?: number; name?: string; detail?: string; last?: boolean };

/** Called while rendering, so it holds no hooks; what it returns in `under`/`over` may be components that do. */
export type SurfaceStyler = (props: BoxProps, ctx: SurfaceContext) => SurfaceFrame | null | undefined;

/** The top bar's three groups, already built, and each control on its own for a look that places them one by one. */
export type TopBarParts = {
  start: ReactNode;
  center: ReactNode;
  end: ReactNode;
  /** The same controls singly. Use the groups or these, not both. `settings` is null when the account button already holds it. */
  controls: { notifications: ReactNode; schedule: ReactNode; update: ReactNode; stella: ReactNode; models: ReactNode; account: ReactNode; settings: ReactNode | null; window: ReactNode };
};

/** A place the rail leads to (Files, Apps, Stella, Search…), ready for a look to draw its own button for. */
export type LookPlace = {
  id: string;
  label: string;
  icon: IconData;
  /** Its panel is open. */
  open: boolean;
  /** Its section is the one showing in the side panel. */
  active: boolean;
  /** Spread on the element that is its button: the id its panel anchors to, its role, label, focus and press. */
  button: BoxProps;
};

/** Where the file viewer and the staged pages stand (`layout.viewerFrame`). */
export type ViewerFrame = { top?: number; start?: number; end?: number; bottom?: number; bay?: boolean };

/** The standard interface's material builders a look can restate (`lookMaterial`). */
export type MaterialSlot = "chrome" | "legible" | "menu" | "dialog" | "composerShell" | "panel" | "previewCard" | "pill";

export type LookFonts = {
  /** Font files to register (imports of `.ttf`/`.otf` files beside the look). */
  files: string[];
  /** Family to use as the app's text face, when the look changes it. */
  sans?: string;
  /** Family to use as the app's monospace face, when the look changes it. */
  mono?: string;
};

export type LookDefinition = {
  id: LookId;
  /** The modes it draws. One entry holds the app in that mode while the look is worn. */
  modes: readonly LookMode[];
  /** Its colours per mode, fed through the same derivation as a theme; absent keeps the user's theme. */
  palette?: Partial<Record<LookMode, ThemeColors>>;
  /** Whether the palette draws flat (no shifting gradient maths in the derived tokens). */
  flat?: boolean;
  /** Final say over the derived tokens (bubble fills, shadows, gradients). Returns the tokens to use. */
  tokens?: (t: Tokens) => Tokens;
  /** For a look whose colours change while it is worn (by the hour of the day): `modes`, `palette` and `tokens` are read again whenever `get()` returns a new value. */
  revision?: { subscribe: (listener: () => void) => () => void; get: () => number };
  fonts?: LookFonts;
  /** Restated materials: each receives the standard result and returns its own, in the same shape. */
  materials?: { [K in MaterialSlot]?: <M>(t: Tokens, base: M) => M };
  /** Built once per token set; restyles every element (radii, springs, families). Keep it cheap: it runs on every prop update. */
  styler?: (t: Tokens) => ElementStyler;
  surfaces?: Partial<Record<SurfaceSlot, SurfaceStyler>>;
  /** The scene behind everything, in place of the theme's gradient. Fills the window; must be idle-cheap. */
  Backdrop?: ComponentType;
  /** Drawn over the app and under dialogs, menus and toasts; inert unless its own pieces take presses. */
  Overlay?: ComponentType;
  /** A column docked at the window's start edge, beside the chat: real width, the chat makes room. */
  Dock?: ComponentType;
  /** Stands in for the empty chat's "Start a conversation". */
  EmptyChat?: ComponentType;
  layout?: {
    /** "hidden" removes the floating places rail (a look whose Dock holds the places instead). */
    rail?: "floating" | "hidden";
    /** Arranges the top bar's groups; absent keeps start | centre | end. */
    topBar?: (parts: TopBarParts) => ReactNode;
    /** Where the arranged top bar's container sits, in place of a 52 pt strip across the top (a side strip, a foot bar, `fixed` corners): these props replace its position and size. Give it `windowDrag` where the window should drag. */
    topBarFrame?: BoxProps;
    /**
     * Draws the places itself, anywhere and in any shape (a hotbar, index tabs, an app grid), in place of
     * the floating rail. Each place's `button` props go on the element that is its button; its panel
     * opens anchored to that element. Position what it returns `absolute` (the chat's region) or `fixed`.
     */
    places?: (places: LookPlace[]) => ReactNode;
    /**
     * The frame the file viewer and the pages that take the stage keep to, given outright or from the window's
     * size: `top` is where they may start (the top bar's height when absent), `start` and `end` how far a staged
     * one stands in from the window's edges (0 when absent), so it fills the look's main pane and leaves its docks showing.
     * `bottom` ends them that far above the window's bottom edge rather than above the composer, and `bay` marks the
     * frame as a bay of its own beside the chat: a floating viewer opens filling it, edge to edge.
     */
    viewerFrame?: ViewerFrame | ((viewportWidth: number, viewportHeight: number) => ViewerFrame);
    /** Which way the places' panels open from their buttons; absent keeps "right", "start". */
    placePanels?: { side?: "left" | "right" | "top" | "bottom"; align?: "start" | "center" | "end"; gap?: number };
    /** The conversation's own measures: how wide the messages' column and the composer may grow (800 each when absent), how far the composer's row sits in from the pane's edges when it has room (48 when absent), the composer's shape: "box" keeps its field above its row of controls, as it is once the text wraps, instead of a one-line pill, and a ground drawn behind the composer and what stacks above it, so messages scroll out at its edge instead of passing behind (none when absent). `align: "start"` holds the column, the composer and what stacks above it to the region's start edge on one measure (a page whose writing begins at a margin; a look that holds them there keeps that edge clear itself). `railClearance: false` drops the room the messages keep at the window's start edge for the floating rail, for a centred column in a look that puts nothing there. */
    chat?: { maxW?: number; composerMaxW?: number; composerPadX?: number; align?: "center" | "start"; composer?: "pill" | "box"; composerGround?: BoxProps; railClearance?: boolean };
    /**
     * Where the viewer first opens when it floats, from the room there is (window points; `floor` is
     * the lowest its bottom edge may go, above the composer). The user can still move and resize it,
     * and it is kept inside the window. Absent, or returning null: centred over the composer.
     */
    viewerRect?: (room: { viewportWidth: number; viewportHeight: number; topbar: number; floor: number }) => { x: number; y: number; width: number; height: number } | null | undefined;
    /**
     * Columns and bands the look docks around the app's content region (`Dock` is the start one):
     * real size, the content makes room. With `stage` this is how a look gives Stella another shape.
     */
    docks?: { end?: ComponentType; top?: ComponentType; bottom?: ComponentType };
    /**
     * Props laid over the app's content region (the chat with its composer, and the pages that take
     * its place; the side viewer stays beside it): margins, a maximum width, a frame, so the region
     * sits where the look's composition wants it. The region is always the same element, so wearing a
     * look never resets what is in it. The top bar is not inside it: it spans the window unless
     * `topBarFrame` says otherwise.
     */
    stage?: BoxProps;
  };
};

export type LookEntry = {
  id: LookId;
  /** i18n key of its name (`app.looks.names.*`). */
  nameKey: string;
  load: () => PromiseLike<{ default: LookDefinition }>;
};
