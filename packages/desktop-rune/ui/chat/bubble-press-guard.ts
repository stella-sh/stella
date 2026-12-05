import { createContext, useContext } from "react";

export const BubblePressGuardContext = createContext(false);

const swallow = () => {};

export const useBubblePressGuard = (): (() => void) | undefined => (useContext(BubblePressGuardContext) ? swallow : undefined);
