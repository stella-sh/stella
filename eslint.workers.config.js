import tseslint from "typescript-eslint";

export default tseslint.config({
  files: [
    "workers/cloud-builder/src/**/*.ts",
    "workers/browser-gateway/src/**/*.ts",
    "workers/device-code-fixture/src/**/*.ts",
    "workers/model-gateway/src/**/*.ts",
    "workers/owner-stores/src/**/*.ts",
    "workers/canvas-share/src/**/*.ts",
    "workers/sites-host/src/**/*.ts",
    "workers/telemetry/src/**/*.ts",
  ],
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      projectService: true,
      tsconfigRootDir: import.meta.dirname,
    },
  },
  plugins: {
    "@typescript-eslint": tseslint.plugin,
  },
  rules: {
    "@typescript-eslint/no-floating-promises": "error",
  },
});
