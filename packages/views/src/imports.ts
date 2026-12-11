// The modules a view may import. "@stella/view" is the view API; the others are what models write
// from web-app habit and the runtime stands in for (runtime/runtime.js `requireModule`): React itself,
// lucide-react's icon components (drawn by the kit's Icon from the same Lucide catalog) and the
// `className` joiners Tailwind code uses (`clsx`, `cn` from "@/lib/utils", `twMerge`).

export const VIEW_API_MODULES: ReadonlySet<string> = new Set(["@stella/view", "react", "react/jsx-runtime", "react-dom"]);
export const LUCIDE_MODULES: ReadonlySet<string> = new Set(["lucide-react", "lucide", "lucide-react-native"]);
export const CLASS_NAME_MODULES: ReadonlySet<string> = new Set(["clsx", "classnames", "tailwind-merge", "@/lib/utils", "~/lib/utils", "@/utils", "@/lib/cn"]);
/** What the class-name modules export (runtime/dialect.js `classNamesModule`). */
export const CLASS_NAME_EXPORTS: ReadonlySet<string> = new Set(["default", "cn", "clsx", "classNames", "twMerge", "twJoin"]);

export const isViewModule = (from: string): boolean => VIEW_API_MODULES.has(from) || LUCIDE_MODULES.has(from) || CLASS_NAME_MODULES.has(from);

export type ViewImport = {
  from: string;
  typeOnly: boolean;
  /** Named imports: the exported name and the local one. */
  named: Array<{ name: string; local: string; typeOnly: boolean }>;
  /** `import X from` / `import * as X from`. */
  whole: string | null;
  /** 1-based line of the import. */
  line: number;
};

const IMPORT_RE = /^[ \t]*import\s+(type\s+)?([\w$*{}\s,]*?)\s*from\s*["']([^"']+)["']/gmu;

/** Advances a monotonic line counter from `(lastIndex, lastLine)` to `index` in O(delta) with zero allocations. */
const lineCounter = (source: string) => {
  let at = 0;
  let line = 1;
  return (index: number): number => {
    while (at < index) {
      const nl = source.indexOf("\n", at);
      if (nl < 0 || nl >= index) break;
      line++;
      at = nl + 1;
    }
    at = index;
    return line;
  };
};

/** The view's `import … from "…"` declarations (side-effect imports aside). */
export function viewImports(source: string): ViewImport[] {
  const out: ViewImport[] = [];
  const lineAt = lineCounter(source);
  for (const match of source.matchAll(IMPORT_RE)) {
    const [, typeOnly, clause = "", from = ""] = match;
    const named: ViewImport["named"] = [];
    const braces = /\{([\s\S]*)\}/u.exec(clause);
    for (const part of (braces?.[1] ?? "").split(",")) {
      const spec = part.trim();
      if (!spec) continue;
      const typed = /^type\s+/u.test(spec);
      const [name = "", local] = spec.replace(/^type\s+/u, "").split(/\s+as\s+/u).map((s) => s.trim());
      if (name) named.push({ name, local: local || name, typeOnly: typed });
    }
    const outside = clause.replace(/\{[\s\S]*\}/u, "").replace(/,/gu, " ").trim();
    const whole = /^(?:\*\s*as\s+)?([A-Za-z_$][\w$]*)$/u.exec(outside)?.[1] ?? null;
    out.push({ from, typeOnly: Boolean(typeOnly), named, whole, line: lineAt(match.index ?? 0) });
  }
  return out;
}

/** The lucide-react icon components a view uses: each named import, and each `Icons.Name` of a whole-module import. */
export function lucideIconImports(source: string, parsedImports?: readonly ViewImport[]): Array<{ name: string; line: number }> {
  const out: Array<{ name: string; line: number }> = [];
  const seen = new Set<string>();
  const add = (name: string, line: number) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ name, line });
  };
  for (const imp of parsedImports ?? viewImports(source)) {
    if (!LUCIDE_MODULES.has(imp.from) || imp.typeOnly) continue;
    for (const spec of imp.named) {
      if (!spec.typeOnly && /^[A-Z]/u.test(spec.name) && spec.name !== "LucideIcon" && spec.name !== "LucideProps" && spec.name !== "Icon") add(spec.name, imp.line);
    }
    if (imp.whole) {
      const lineAt = lineCounter(source);
      const member = new RegExp(`(?:^|[^\\w$.])${imp.whole.replace(/\$/gu, "\\$")}\\.([A-Z][\\w$]*)`, "gu");
      for (const use of source.matchAll(member)) add(use[1]!, lineAt(use.index ?? 0));
    }
  }
  return out;
}
