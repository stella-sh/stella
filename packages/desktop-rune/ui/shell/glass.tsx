import type { FxLayer, Glass } from "../../host/rune-jsx/props";
import { chromeGlass } from "../kit/chrome-glass";
import { useTokens, type Tokens } from "../theme";

export { chromeGlass };

export const COMPOSER_GLASS_ID = "chat-composer-glass";
const COMPOSER_GROUP = "chat-composer";

export function composerGroupGlass(t: Tokens, { grows = false, spacing = 20, veil }: { grows?: boolean; spacing?: number; veil?: number } = {}): FxLayer | undefined {
  const fx = chromeGlass(t).composer.fx as { glass: Glass } | undefined;
  if (!fx) return undefined;
  return { glass: { ...fx.glass, group: COMPOSER_GROUP, spacing, ...(veil === undefined ? {} : { veil: Math.max(veil, fx.glass.veil ?? 0) }), ...(grows ? { morphFrom: COMPOSER_GLASS_ID, morphUnified: false } : {}) } };
}

export function GlassSheen({ radius }: { radius: number }) {
  const sheen = chromeGlass(useTokens()).sheen;
  if (!sheen) return null;
  return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius} gradient={sheen} inert />;
}
