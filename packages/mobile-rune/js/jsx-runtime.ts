// React's JSX runtime for the phone's `rune-jsx`, with text fields as the running binary needs them.
import * as React from "react/jsx-runtime";
import { forFields } from "./secure-input";

export const Fragment = React.Fragment;
export const jsx = forFields(React.jsx);
export const jsxs = forFields(React.jsxs);