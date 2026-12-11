import { createContext, useContext } from "react";

export const EngineWindowContext = createContext("main");

export const useEngineWindowId = () => useContext(EngineWindowContext);
