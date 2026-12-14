import { createContext } from "react";
import type { Layout } from "../../../host/rune-jsx/props";

export const WelcomeLayoutContext = createContext<{ compact: boolean; onLayout?: (layout: Layout) => void }>({ compact: false });
