import { createContext, useContext } from "react";

/**
 * The one solid ink a brand mark draws in when it sits on a filled control: Stella's gradient star
 * on a primary pill reads as a white star. `null` (the default): the mark keeps its own colours.
 */
export const MarkInk = createContext<string | null>(null);

export const useMarkInk = () => useContext(MarkInk);
