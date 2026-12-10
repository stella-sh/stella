import { createContext } from "react";
import type { Layout } from "../../../host/rune-jsx/props";

/** Where Stella's welcome sits in the chat: the chat column keeps the starter chips off it. */
export const WelcomeLayoutContext = createContext<((layout: Layout) => void) | null>(null);
