import { RUNE_CONTROLS, RUNE_REQUIRED_PROPS, runePropTypes } from "./rune-contract";

// A small ambient environment, deliberately separate from the React/DOM-like
// declarations of the original Views kit (which otherwise accepts e.g. <div>).
export function runeTypeDeclarations(inline = false): string {
  const props = (tag: string) => Object.entries(runePropTypes(tag))
    .map(([name, type]) => `  ${name}${RUNE_REQUIRED_PROPS[tag]?.includes(name) ? "" : "?"}: ${type};`).join("\n");
  return `
type RuneSize = number | "full" | \`\${number}%\`;
type RunePoint = { x?: number; y?: number };
interface RuneProps {
${props("col")}
}
interface RuneInput {
${props("input")}
}
interface RuneIcon {
${props("icon")}
}
type RuneTone = "good" | "warn" | "bad";
type RuneItem = string | readonly (string | number | null)[] | { name: string | number; value?: string | number | null; note?: string | number | null; tone?: RuneTone; icon?: string };
type RunePath = { d: string; fill?: string; stroke?: string; strokeWidth?: number };
interface RuneVector {
${props("vector")}
}
interface RuneGlass {
${props("glass")}
}
type RuneTextProps = RuneProps & { href?: string };
type RuneText = string | number | null | undefined | boolean;
type RuneChild = RuneText | JSX.Element | readonly RuneChild[];
type RuneRun = RuneText | { text: string | number; color?: string; bold?: boolean; weight?: RuneProps["weight"]; italic?: boolean; mono?: boolean; size?: number; underline?: boolean; strike?: boolean };
type RuneBox = RuneProps & { children?: RuneChild };
declare namespace JSX {
  interface IntrinsicElements {
    ${inline ? "" : ["image", "video", "audio"].map(tag => `${tag}: {${props(tag)}};`).join("\n    ")}
    col: RuneBox; row: RuneBox; box: RuneBox; spacer: RuneBox;
    text: RuneTextProps & { children?: RuneText | readonly RuneText[] };
    rich: RuneProps & { children?: RuneRun | readonly RuneRun[] };
    glass: RuneGlass & { children?: RuneChild }; input: RuneInput; icon: RuneIcon; vector: RuneVector;
  }
}
type RuneContainer<Props = RuneProps> = {
  (props?: Props | null, children?: readonly RuneChild[]): JSX.Element;
  (children: readonly RuneChild[]): JSX.Element;
};
declare function require(name: "@rune/ui"): {
  ${Object.entries(RUNE_CONTROLS).map(([name, signature]) => name + signature + ";").join("\n  ")}
  col: RuneContainer; row: RuneContainer; box: RuneContainer; spacer: RuneContainer; glass: RuneContainer<RuneGlass>;
  text(content: string | number, props?: RuneTextProps | null): JSX.Element;
  rich(items: readonly RuneRun[], props?: RuneProps): JSX.Element;
  input(props: RuneInput): JSX.Element; icon(props: RuneIcon): JSX.Element; vector(props: RuneVector): JSX.Element;
  ${inline ? "" : ["image", "video", "audio"].map(tag => `${tag}(props: JSX.IntrinsicElements["${tag}"]): JSX.Element;`).join("\n  ")}
  hex(color: string): string; h(tag: any, props: any, ...children: RuneChild[]): JSX.Element; Fragment: any;
};
type RuneStella = typeof import("@stella/view").stella;
declare function require(name: "@stella/view"): ${inline ? 'Pick<RuneStella, "send" | "haptic" | "openUrl" | "sound">' : 'Omit<RuneStella, "storage">'} & {
  readonly data: any; readonly theme: { dark: boolean; accent: string; platform: string };
  readonly viewport: { width: number; height: number };
  readonly kind: "app" | "view";
  invalidate(): void;
  setTimeout(fn: () => void, delayMs: number): number; clearTimeout(id: number): void;
  setInterval(fn: () => void, delayMs: number): number; clearInterval(id: number): void;
  onData(fn: (data: any) => void): () => void;
  onTheme(fn: (theme: {dark: boolean; accent: string; platform: string}) => void): () => void;
  storage: Omit<RuneStella["storage"], "get"> & {
    get<T = any>(key: string): T | undefined; all(): Record<string, any>;
    onChange(fn: (key: string, value: any) => void): () => void;
  };
};
interface RuneView { dark: boolean; Handler<T>(fn: T): T }
declare const module: { exports: { render(view: RuneView): RuneChild } };
`;
}
