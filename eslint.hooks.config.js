// Rules of Hooks over everything the phone and desktop UIs render (desktop-rune/ui, mobile-rune/ui and js):
// a hook after an early return or under a condition renders a different number of hooks from one
// render to the next, which React answers with error #310 and the phone with "Stella couldn't open"
// (ota-120-b, 2026-12). `bun run lint:hooks`; scripts/ota.ts refuses to publish a bundle that fails it.
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

export default [
  { ignores: ["**/node_modules/**", "**/dist/**", "**/*.gen.ts", "**/*.generated.ts"] },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    // Registered (not enabled) so the files' own eslint-disable comments for these plugins resolve.
    plugins: { "react-hooks": reactHooks, "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: { "react-hooks/rules-of-hooks": "error" },
  },
];