// Whether the text fields of a finished phone bundle go through js/secure-input.ts. A field whose JSX
// comes from React itself shows a password as plain text on Android binaries up to 1.3.0, and nothing
// else notices. js/build.ts and scripts/ota.ts stop on what this returns.

/** What is wrong with the bundle's text fields, or null. React's own runtime is always called as a member (`x.jsx(…)`), the phone's by its bare name. */
export const textFieldProblem = (js: string): string | null => {
  const direct = js.match(/\.jsxs?(?:DEV)?\)?\(\s*"input"/g)?.length ?? 0;
  if (direct) return `${direct} text field(s) take their JSX from React itself, not from js/jsx-runtime.ts`;
  if (!js.includes("secureDots")) return "js/secure-input.ts isn't in the bundle";
  if (!/(?<![.\w$])[\w$]+\(\s*"input",\s*\{[^{}]*?\bsecure:\s*[\w$.]+\s*===\s*"password"/.test(js)) return "the kit's password field (desktop-rune/ui/kit/compat/fields.tsx) wasn't found, so it can't be checked: update js/text-fields.ts with it";
  return null;
};
