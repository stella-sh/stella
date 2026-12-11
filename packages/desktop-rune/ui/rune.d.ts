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
    windowPortal: typeof import("../host/reconciler").windowPortal;
    pressedByKeys: () => boolean;
    setPressOnDown?: typeof import("../host/reconciler").setPressOnDown;
    setElementStyler?: typeof import("../host/reconciler").setElementStyler;
    commitAsSwap?: typeof import("../host/reconciler").commitAsSwap;
    modalOpen?: () => boolean;
    presented?: () => boolean;
    commitGeneration?: () => number;
    chat?: { conversationId: string; send(text: string): Promise<void> };
    host?: import("../host/services/ui-host").UiHost;
    views?: import("../host/views/views-host").ViewsHost;
  };
}
