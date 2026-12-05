// What views may write from React and web habit, which the runtime maps onto the kit
// (runtime/dialect.js): lowercase HTML elements with `className` (Tailwind) and `style`, React DOM
// events, the rest of React's API and types, the class-name helpers, and the web's `fetch`,
// `localStorage` and `window`. The kit in view.d.ts stays the API to write with.

declare namespace StellaWeb {
  type Target = { value: string; checked: boolean; valueAsNumber: number; name?: string; id?: string; type: string; files: FileList | null };
  /** A file from `<input type="file">`: the browser's File, plus the picked file's `dataUrl`, `width` and `height` for images. */
  type File = Omit<import("@stella/view").PickedFile, "text" | "bytes"> & {
    lastModified: number;
    webkitRelativePath: string;
    text(): Promise<string>;
    arrayBuffer(): Promise<Uint8Array>;
    bytes(): Promise<Uint8Array>;
  };
  type FileList = File[] & { item(index: number): File | null };
  type Event<_T = unknown> = {
    type: string;
    target: Target;
    currentTarget: Target;
    key: string;
    code: string;
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    clientX: number;
    clientY: number;
    nativeEvent: Event;
    defaultPrevented: boolean;
    preventDefault(): void;
    stopPropagation(): void;
    persist(): void;
  };
  type Style = { [property: string]: string | number | undefined };
  type Props = {
    key?: import("@stella/view").Key;
    children?: import("@stella/view").Child;
    className?: string;
    class?: string;
    style?: Style;
    onClick?: (event: Event) => void;
    onChange?: (event: Event) => void;
    onInput?: (event: Event) => void;
    onSubmit?: (event: Event) => void;
    onKeyDown?: (event: Event) => void;
    [prop: string]: unknown;
  };
  type Element = { value: string; checked: boolean; focus(): void; blur(): void; click(): void; files: FileList | null };
}

declare namespace JSX {
  interface IntrinsicElements {
    [tag: string]: StellaWeb.Props;
  }
}

interface HTMLElement extends StellaWeb.Element {}
interface HTMLDivElement extends HTMLElement {}
interface HTMLSpanElement extends HTMLElement {}
interface HTMLInputElement extends HTMLElement {}
interface HTMLTextAreaElement extends HTMLElement {}
interface HTMLSelectElement extends HTMLElement {}
interface HTMLButtonElement extends HTMLElement {}
interface HTMLFormElement extends HTMLElement {}
interface HTMLAnchorElement extends HTMLElement {}
interface HTMLImageElement extends HTMLElement {}

type StellaWebStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  key(index: number): string | null;
  readonly length: number;
};
declare const localStorage: StellaWebStorage;
declare const sessionStorage: StellaWebStorage;
type StellaWebResponse = Omit<import("@stella/view").FetchResponse, "headers" | "json"> & {
  headers: Record<string, string> & { get(name: string): string | null; has(name: string): boolean };
  json<T = any>(): Promise<T>;
};
declare function fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<StellaWebResponse>;
declare function alert(message?: unknown): void;
type File = StellaWeb.File;
type FileList = StellaWeb.FileList;
type Blob = StellaWeb.File;
/** Reads a picked file; `readAsDataURL` of an image gives its preview (`file.dataUrl`). */
declare class FileReader {
  result: string | Uint8Array | null;
  error: unknown;
  readyState: number;
  onload: ((event: { target: FileReader }) => void) | null;
  onloadend: ((event: { target: FileReader }) => void) | null;
  onerror: ((event: { target: FileReader }) => void) | null;
  addEventListener(type: "load" | "loadend" | "error", fn: (event: { target: FileReader }) => void): void;
  removeEventListener(type: string, fn: (event: { target: FileReader }) => void): void;
  readAsDataURL(file: Blob | import("@stella/view").PickedFile): void;
  readAsText(file: Blob | import("@stella/view").PickedFile): void;
  readAsArrayBuffer(file: Blob | import("@stella/view").PickedFile): void;
  readAsBinaryString(file: Blob | import("@stella/view").PickedFile): void;
  abort(): void;
}
declare class URL {
  constructor(url: string, base?: string);
  href: string; origin: string; protocol: string; host: string; hostname: string; port: string; pathname: string; search: string; hash: string;
  searchParams: { get(name: string): string | null; has(name: string): boolean; set(name: string, value: string): void; append(name: string, value: string): void; toString(): string };
  toString(): string;
  /** A picked image's preview (`file.dataUrl`), for `<img src>`. */
  static createObjectURL(file: Blob | import("@stella/view").PickedFile): string;
  static revokeObjectURL(url: string): void;
}
declare const navigator: { language: string; languages: string[]; userAgent: string; clipboard: { writeText(text: string): Promise<void>; readText(): Promise<string> } };
declare const window: {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly devicePixelRatio: number;
  localStorage: StellaWebStorage;
  sessionStorage: StellaWebStorage;
  fetch: typeof fetch;
  alert: typeof alert;
  navigator: typeof navigator;
  open(url: string): null;
  confirm(message?: string): boolean;
  matchMedia(query: string): { matches: boolean; media: string };
  addEventListener(type: string, fn: (...args: never[]) => void): void;
  removeEventListener(type: string, fn: (...args: never[]) => void): void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  location: { href: string; pathname: string; search: string; hash: string };
};

declare module "@stella/view" {
  /** React habits the kit's own elements take too. */
  interface HostHabits {
    className?: string;
    style?: StellaWeb.Style;
    onClick?: (event: StellaWeb.Event) => void;
    onMouseEnter?: (event: StellaWeb.Event) => void;
    onMouseLeave?: (event: StellaWeb.Event) => void;
  }
  export const Children: StellaReact.Extras["Children"];
  export const cloneElement: StellaReact.Extras["cloneElement"];
  export const isValidElement: StellaReact.Extras["isValidElement"];
  export const forwardRef: StellaReact.Extras["forwardRef"];
  export const StrictMode: StellaReact.Extras["StrictMode"];
  export const Suspense: StellaReact.Extras["Suspense"];
  export const Profiler: StellaReact.Extras["Profiler"];
  export const useId: StellaReact.Extras["useId"];
  export const useTransition: StellaReact.Extras["useTransition"];
  export const startTransition: StellaReact.Extras["startTransition"];
  export const useDeferredValue: StellaReact.Extras["useDeferredValue"];
  export const useInsertionEffect: StellaReact.Extras["useInsertionEffect"];
  export const useImperativeHandle: StellaReact.Extras["useImperativeHandle"];
  export const useSyncExternalStore: StellaReact.Extras["useSyncExternalStore"];
  export const useDebugValue: StellaReact.Extras["useDebugValue"];
  export const version: string;
}

declare namespace StellaReact {
  type Child = import("@stella/view").Child;
  type ReactNode = Child;
  type ReactElement = import("@stella/view").Element;
  type FC<P = {}> = (props: P & { children?: Child }) => Child;
  type ComponentType<P = {}> = FC<P>;
  type PropsWithChildren<P = {}> = P & { children?: Child };
  type ComponentProps<T> = T extends (props: infer P) => unknown ? P : StellaWeb.Props;
  type CSSProperties = StellaWeb.Style;
  type Dispatch<A> = (action: A) => void;
  type SetStateAction<S> = S | ((prev: S) => S);
  type MutableRefObject<T> = { current: T };
  type RefObject<T> = { current: T | null };
  type Ref<T> = RefObject<T> | ((value: T | null) => void) | null;
  type SyntheticEvent<T = unknown> = StellaWeb.Event<T>;
  type ChangeEvent<T = unknown> = StellaWeb.Event<T>;
  type MouseEvent<T = unknown> = StellaWeb.Event<T>;
  type FormEvent<T = unknown> = StellaWeb.Event<T>;
  type KeyboardEvent<T = unknown> = StellaWeb.Event<T>;
  type HTMLAttributes<_T = unknown> = StellaWeb.Props;
  type ButtonHTMLAttributes<_T = unknown> = StellaWeb.Props;
  type InputHTMLAttributes<_T = unknown> = StellaWeb.Props;
  type Extras = {
    Children: {
      map<R>(children: Child, fn: (child: Child, index: number) => R): R[];
      forEach(children: Child, fn: (child: Child, index: number) => void): void;
      toArray(children: Child): Child[];
      count(children: Child): number;
      only(children: Child): Child;
    };
    cloneElement(element: ReactElement, props?: Record<string, unknown>, ...children: Child[]): ReactElement;
    isValidElement(value: unknown): value is ReactElement;
    forwardRef<P, T = unknown>(render: (props: P, ref: Ref<T>) => Child): FC<P & { ref?: Ref<T> }>;
    StrictMode: FC;
    Suspense: FC<{ fallback?: Child }>;
    Profiler: FC<{ id?: string }>;
    useId(): string;
    useTransition(): [boolean, (fn: () => void) => void];
    startTransition(fn: () => void): void;
    useDeferredValue<T>(value: T): T;
    useInsertionEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
    useImperativeHandle<T>(ref: Ref<T> | undefined, make: () => T, deps?: readonly unknown[]): void;
    useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T): T;
    useDebugValue(value: unknown): void;
    version: string;
  };
}

/** React's types with no import, as @types/react's global `React` namespace gives them (`React.ChangeEvent<HTMLInputElement>`). */
declare namespace React {
  type ReactNode = StellaReact.ReactNode;
  type ReactElement = StellaReact.ReactElement;
  type FC<P = {}> = StellaReact.FC<P>;
  type FunctionComponent<P = {}> = StellaReact.FC<P>;
  type ComponentType<P = {}> = StellaReact.ComponentType<P>;
  type PropsWithChildren<P = {}> = StellaReact.PropsWithChildren<P>;
  type CSSProperties = StellaReact.CSSProperties;
  type Dispatch<A> = StellaReact.Dispatch<A>;
  type SetStateAction<S> = StellaReact.SetStateAction<S>;
  type MutableRefObject<T> = StellaReact.MutableRefObject<T>;
  type RefObject<T> = StellaReact.RefObject<T>;
  type SyntheticEvent<T = unknown> = StellaReact.SyntheticEvent<T>;
  type ChangeEvent<T = unknown> = StellaReact.ChangeEvent<T>;
  type MouseEvent<T = unknown> = StellaReact.MouseEvent<T>;
  type FormEvent<T = unknown> = StellaReact.FormEvent<T>;
  type KeyboardEvent<T = unknown> = StellaReact.KeyboardEvent<T>;
}

declare module "react" {
  export type ReactNode = StellaReact.ReactNode;
  export type ReactElement = StellaReact.ReactElement;
  export type FC<P = {}> = StellaReact.FC<P>;
  export type FunctionComponent<P = {}> = StellaReact.FC<P>;
  export type ComponentType<P = {}> = StellaReact.ComponentType<P>;
  export type PropsWithChildren<P = {}> = StellaReact.PropsWithChildren<P>;
  export type ComponentProps<T> = StellaReact.ComponentProps<T>;
  export type CSSProperties = StellaReact.CSSProperties;
  export type Dispatch<A> = StellaReact.Dispatch<A>;
  export type SetStateAction<S> = StellaReact.SetStateAction<S>;
  export type MutableRefObject<T> = StellaReact.MutableRefObject<T>;
  export type RefObject<T> = StellaReact.RefObject<T>;
  export type Ref<T> = StellaReact.Ref<T>;
  export type SyntheticEvent<T = unknown> = StellaReact.SyntheticEvent<T>;
  export type ChangeEvent<T = unknown> = StellaReact.ChangeEvent<T>;
  export type MouseEvent<T = unknown> = StellaReact.MouseEvent<T>;
  export type FormEvent<T = unknown> = StellaReact.FormEvent<T>;
  export type KeyboardEvent<T = unknown> = StellaReact.KeyboardEvent<T>;
  export type HTMLAttributes<T = unknown> = StellaReact.HTMLAttributes<T>;
  export type ButtonHTMLAttributes<T = unknown> = StellaReact.ButtonHTMLAttributes<T>;
  export type InputHTMLAttributes<T = unknown> = StellaReact.InputHTMLAttributes<T>;
  const React: typeof import("@stella/view");
  namespace React {
    type ReactNode = StellaReact.ReactNode;
    type ReactElement = StellaReact.ReactElement;
    type FC<P = {}> = StellaReact.FC<P>;
    type FunctionComponent<P = {}> = StellaReact.FC<P>;
    type ComponentType<P = {}> = StellaReact.ComponentType<P>;
    type PropsWithChildren<P = {}> = StellaReact.PropsWithChildren<P>;
    type ComponentProps<T> = StellaReact.ComponentProps<T>;
    type CSSProperties = StellaReact.CSSProperties;
    type Dispatch<A> = StellaReact.Dispatch<A>;
    type SetStateAction<S> = StellaReact.SetStateAction<S>;
    type MutableRefObject<T> = StellaReact.MutableRefObject<T>;
    type RefObject<T> = StellaReact.RefObject<T>;
    type Ref<T> = StellaReact.Ref<T>;
    type SyntheticEvent<T = unknown> = StellaReact.SyntheticEvent<T>;
    type ChangeEvent<T = unknown> = StellaReact.ChangeEvent<T>;
    type MouseEvent<T = unknown> = StellaReact.MouseEvent<T>;
    type FormEvent<T = unknown> = StellaReact.FormEvent<T>;
    type KeyboardEvent<T = unknown> = StellaReact.KeyboardEvent<T>;
    type HTMLAttributes<T = unknown> = StellaReact.HTMLAttributes<T>;
  }
  export default React;
}
declare module "react-dom" {
  export * from "react";
}

type StellaClassValue = string | number | boolean | null | undefined | StellaClassValue[] | { [name: string]: unknown };
declare module "clsx" {
  export type ClassValue = StellaClassValue;
  export function clsx(...inputs: StellaClassValue[]): string;
  export default clsx;
}
declare module "classnames" {
  export default function classNames(...inputs: StellaClassValue[]): string;
}
declare module "tailwind-merge" {
  export function twMerge(...inputs: StellaClassValue[]): string;
  export function twJoin(...inputs: StellaClassValue[]): string;
}
declare module "@/lib/utils" {
  export function cn(...inputs: StellaClassValue[]): string;
}
declare module "~/lib/utils" {
  export function cn(...inputs: StellaClassValue[]): string;
}
declare module "@/utils" {
  export function cn(...inputs: StellaClassValue[]): string;
}
declare module "@/lib/cn" {
  export function cn(...inputs: StellaClassValue[]): string;
}
