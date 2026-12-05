import { createContext, useContext } from "react";

export const DismissLayer = createContext<(() => void) | null>(null);
export const useDismissLayer = () => useContext(DismissLayer);
