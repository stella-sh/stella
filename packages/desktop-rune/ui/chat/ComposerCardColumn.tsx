import { createContext, useContext, useState, type ReactNode } from "react";

const CardWidth = createContext<number | null>(null);

/** Measure the persistent column, not each arriving card. Before the first layout the
 * phone already knows the width of its full-bleed chat from the native viewport. */
export function ComposerCardColumn({ children, shrink }: { children: ReactNode; shrink?: boolean }) {
  const [width, setWidth] = useState(() => window.innerWidth);
  return (
    <col w="full" shrink={shrink} minH={shrink ? 0 : undefined} onSize={({ w }) => { if (w > 0) setWidth(w); }}>
      <CardWidth.Provider value={width}>{children}</CardWidth.Provider>
    </col>
  );
}

export const useComposerCardWidth = () => useContext(CardWidth) ?? window.innerWidth;
