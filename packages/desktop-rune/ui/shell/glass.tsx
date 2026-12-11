import type { FxLayer, Glass } from "../../host/rune-jsx/props";
import { chromeGlass } from "../kit/chrome-glass";
import { useTokens, type Tokens } from "../theme";

export { chromeGlass };

/** Shared glass group for the composer and the scroll-to-bottom droplet that rises out of it. */
export const COMPOSER_GLASS_ID = "chat-composer-glass";
const COMPOSER_GROUP = "chat-composer";

/** The composer's glass joined to its group; `grows` makes a small control (scroll-to-bottom) emerge from the composer and fall back in without absorbing it. */
export function composerGroupGlass(t: Tokens, grows = false): FxLayer | undefined {
  const fx = chromeGlass(t).composer.fx as { glass: Glass } | undefined;
  if (!fx) return undefined;
  return { glass: { ...fx.glass, group: COMPOSER_GROUP, spacing: 20, ...(grows ? { morphFrom: COMPOSER_GLASS_ID, morphUnified: false } : {}) } };
}

/** The faint top-to-bottom lightening inside a dark glass control; nothing in light or solid. Put it first among the control's children. */
export function GlassSheen({ radius }: { radius: number }) {
  const sheen = chromeGlass(useTokens()).sheen;
  if (!sheen) return null;
  return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius} gradient={sheen} inert />;
}
