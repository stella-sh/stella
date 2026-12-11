import { createContext, useContext } from "react";

/**
 * True inside a surface whose backdrop closes on press (the focused-message overlay): message bubbles
 * then swallow their own presses so only a press outside them reaches the backdrop.
 */
export const BubblePressGuardContext = createContext(false);

const swallow = () => {};

/** `onPress` for a message bubble: a no-op that stops the press inside a guarded surface, else nothing. */
export const useBubblePressGuard = (): (() => void) | undefined => (useContext(BubblePressGuardContext) ? swallow : undefined);
