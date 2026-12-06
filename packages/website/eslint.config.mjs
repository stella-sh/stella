import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".open-next/**",
    ".wrangler/**",
    "public/chat-app/**",
  ]),
  // eslint-plugin-react's version "detect" calls an API ESLint 10 removed; pin it to the installed React.
  { settings: { react: { version: "19.3" } } },
]);

export default eslintConfig;
