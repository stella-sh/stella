import { useTokens } from "../theme";
import { BRAND_TINTS } from "../theme/brand";
import { Icon, Icons, type IconData } from "./icons";
import { StellaMark } from "./Misc";

const BRAND_KEY_ALIASES: Record<string, string> = { chatgpt: "openai", "kimi-coding": "kimi", "vercel-ai-gateway": "vercel", "github-copilot": "githubcopilot", antigravity: "gemini" };

/** A provider's mark: Stella's, Claude's, a full-colour logo, a glyph in the brand's tint, or a box. */
export function BrandIcon({ brand, size = 16, color }: { brand: string; size?: number; color?: string }) {
  const t = useTokens();
  if (brand === "stella") return <StellaMark size={size} />;
  if (brand === "anthropic") return <Icon icon={Icons.mark.claude} size={size} />;
  const key = BRAND_KEY_ALIASES[brand] ?? brand;
  const brands = Icons.brand as Record<string, IconData>;
  const colored = brands[`${key}-color`];
  if (colored) return <Icon icon={colored} size={size} />;
  const glyph = brands[key];
  if (!glyph) return <Icon icon={Icons.stella.Box} size={size} strokeWidth={1.75} color={color ?? t.c.foreground} />;
  return <Icon icon={glyph} size={size} color={BRAND_TINTS[key] ?? color ?? t.c.foreground} />;
}
