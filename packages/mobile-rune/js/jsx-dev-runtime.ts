// React's development JSX runtime for the phone's `rune-jsx` (jsx-runtime.ts).
import * as React from "react/jsx-dev-runtime";
import { forFields } from "./secure-input";

export const Fragment = React.Fragment;
export const jsxDEV = forFields(React.jsxDEV);