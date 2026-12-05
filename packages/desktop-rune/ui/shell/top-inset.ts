import { createContext, useContext } from "react";

export const TopInsetContext = createContext(0);

export const useTopInset = () => useContext(TopInsetContext);
