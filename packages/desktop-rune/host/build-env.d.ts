// What the UI build (host/vite-compat.ts, web/build-plugin.ts) gives modules beyond plain
// TypeScript: `import.meta.env`, `import.meta.glob` and asset imports that resolve to URLs.

interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
  readonly [key: `VITE_${string}`]: string | undefined;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
  glob<T = Record<string, unknown>>(pattern: string | string[], options: { eager: true; import?: string }): Record<string, T>;
  glob<T = Record<string, unknown>>(pattern: string | string[], options?: { eager?: false; import?: string }): Record<string, () => Promise<T>>;
}

declare module "*.png" { const url: string; export default url; }
declare module "*.jpg" { const url: string; export default url; }
declare module "*.jpeg" { const url: string; export default url; }
declare module "*.gif" { const url: string; export default url; }
declare module "*.webp" { const url: string; export default url; }
declare module "*.svg" { const url: string; export default url; }
declare module "*.ttf" { const url: string; export default url; }
declare module "*.woff2" { const url: string; export default url; }
declare module "*.mp3" { const url: string; export default url; }
declare module "*.wav" { const url: string; export default url; }
