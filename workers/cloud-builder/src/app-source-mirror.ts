import type { AppSourceRemote } from "@stella/contracts/backend/app-source";
import pins from "./app-source-mirrors.json";

// Opt in a deployment by pinning the three public Git refs alongside the
// builder and its signed Rune manifest. No request-supplied host or remote.
type MirrorPin = { builder: string; manifest: string; rune: string; main: string; notes: string };
export type MirrorEnvironment = { CLOUD_BUILDER_PUBLIC_URL?: string; APP_BUNDLE_MANIFEST_URL_RUNE?: string };
const mirrors: readonly MirrorPin[] = pins;
const ACCESS_MS = 3 * 60_000;

const currentRune = async (artifacts: Artifacts) => {
  const repo = await artifacts.get("upstream");
  try {
    // Same branch lookup as AppReleaseChannel. Do not use a cached release
    // frame: an advance or rollback must stop issuing the old mirror at once.
    const [tip] = await repo.log({ ref: "rune", limit: 1 });
    return tip?.hash;
  } finally {
    (repo as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
  }
};

const published = async (remote: string, pin: MirrorPin, signal: AbortSignal) => {
  // The publisher writes info/refs last. Only advertise a complete public
  // snapshot, including the signing notes. Never follow redirects or send auth.
  const response = await fetch(`${remote}/info/refs`, { redirect: "manual", signal });
  if (response.status !== 200 || Number(response.headers.get("content-length")) > 1024) {
    await response.body?.cancel();
    return false;
  }
  const lines = (await response.text()).trimEnd().split(/\r?\n/u);
  return lines.length === 3 && lines.includes(`${pin.rune}\trefs/heads/rune`) &&
    lines.includes(`${pin.main}\trefs/heads/main`) && lines.includes(`${pin.notes}\trefs/notes/stella-release`);
};

/** A public lease never enters the Artifacts token cache or the fork path. */
export const publicUpstream = async (artifacts: Artifacts, env: MirrorEnvironment): Promise<AppSourceRemote | null> => {
  const pin = mirrors.find(item => item.builder === env.CLOUD_BUILDER_PUBLIC_URL && item.manifest === env.APP_BUNDLE_MANIFEST_URL_RUNE);
  if (!pin || ![pin.rune, pin.main, pin.notes].every(hash => /^[0-9a-f]{40}$/u.test(hash))) return null;
  try {
    const manifest = new URL(pin.manifest);
    const namespace = /^\/app-bundles\/([a-zA-Z0-9_-]+)\/app-bundle-rune\.json$/u.exec(manifest.pathname)?.[1];
    if (!namespace || manifest.protocol !== "https:" || manifest.username || manifest.password) return null;
    const remote = new URL(`${pin.rune}/git/${namespace}/upstream.git`, manifest).href;
    const signal = AbortSignal.timeout(3_000);
    const ready = Promise.all([currentRune(artifacts), published(remote, pin, signal)])
      .then(([tip, present]) => tip === pin.rune && present);
    const timeout = new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
    if (!await Promise.race([ready, timeout])) return null;
    return { remote, token: "public", expiresAt: Date.now() + ACCESS_MS };
  } catch {
    return null;
  }
};