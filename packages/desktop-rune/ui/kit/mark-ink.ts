import { createContext, useContext } from "react";

export const MarkInk = createContext<string | null>(null);

export const useMarkInk = () => useContext(MarkInk);
