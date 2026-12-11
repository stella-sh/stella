// Rune host elements for JSX: the prop types live in host/rune-jsx/props.ts (host/ELEMENTS.md).
import type {} from "react";

export type * from "../host/rune-jsx/props";

declare global {
  var stella: {
    store: import("../host/store").Store;
    useStore: <T>(sel: (s: import("../host/store").AppState) => T) => T;
    command: (v: Record<string, unknown>) => void;
    engine: typeof import("../host/bridge").engine;
    on: typeof import("../host/bridge").onEngineEvent;
    now: () => number;
    /** Renders a `<window>` as a root child from anywhere in the tree, keeping context. */
    windowPortal: typeof import("../host/reconciler").windowPortal;
    /** Whether the press being handled came from Return or Space, not the pointer (a menu the keys opened focuses its first item). */
    pressedByKeys: () => boolean;
    /** Marks the element `id` as a menu trigger (or unmarks it): the mouse presses it on the way down, not on release. */
    setPressOnDown?: typeof import("../host/reconciler").setPressOnDown;
    /** Sets or clears a look's element styler (`ui/looks`); absent on a host from before looks. */
    setElementStyler?: typeof import("../host/reconciler").setElementStyler;
    /** Runs a change and commits it as the commit a swap transition (`swapfx.begin`) waits for; absent on a host from before looks. */
    commitAsSwap?: typeof import("../host/reconciler").commitAsSwap;
    /** Whether a modal layer (a dialog, menu, popover) is open: something that asks the user waits for none. */
    modalOpen?: () => boolean;
    /** The runtime's default conversation, when the host runs Stella's services. */
    chat?: { conversationId: string; send(text: string): Promise<void> };
    /** Main's windows, their desktop API and message boxes, when the host runs Stella's services. */
    host?: import("../host/services/ui-host").UiHost;
    /** Runs Stella Views (`*.view.tsx`) on the engine's script VM and hands their trees to the UI. */
    views?: import("../host/views/views-host").ViewsHost;
  };
}
