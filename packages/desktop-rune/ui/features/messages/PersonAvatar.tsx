import { memo } from "react";
import type { SocialPresence } from "@stella/contracts/backend/social";
import { fixed, useTokens } from "../../theme";
import { Icon } from "../../kit";
import { MessagesIcons } from "./icons";

const HUES = ["#3493d9", "#7449c5", "#be57a4", "#00a2c7", "#4878db", "#c9733a", "#2f9e6e", "#b85a5a"];

const hueOf = (seed: string) => {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return HUES[h % HUES.length]!;
};

export const initialsOf = (name: string) => {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  const first = parts[0]?.[0] ?? "?";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
};

export const PRESENCE_COLORS = { online: "#30a46c", idle: "#e5a00d" } as const;

export const PersonAvatar = memo(function PersonAvatar({ id, name, src, size, presence, ring }: { id: string; name: string; src?: string | null; size: number; presence?: SocialPresence; ring?: string }) {
  const t = useTokens();
  const dot = presence && presence !== "offline" ? PRESENCE_COLORS[presence] : null;
  const dotSize = Math.max(8, Math.round(size * 0.3));
  return (
    <box w={size} h={size} shrink={false}>
      {src ? (
        <image src={src} fit="cover" w={size} h={size} radius={size / 2} />
      ) : (
        <box w={size} h={size} center radius={size / 2} fill={hueOf(id)}>
          <text size={Math.round(size * 0.38)} weight={600} lineHeight={Math.round(size * 0.38) + 2} color={fixed.white} nowrap>
            {initialsOf(name)}
          </text>
        </box>
      )}
      {dot ? <box absolute={{ right: -1, bottom: -1 }} w={dotSize} h={dotSize} radius={dotSize / 2} fill={dot} border={ring ?? t.c.background} borderWidth={2} /> : null}
    </box>
  );
});

export const GroupAvatar = memo(function GroupAvatar({ size, src }: { size: number; src?: string | null }) {
  const t = useTokens();
  if (src) return <image src={src} fit="cover" w={size} h={size} radius={size / 2} shrink={false} />;
  return (
    <box w={size} h={size} center shrink={false} radius={size / 2} fill={t.c.surfaceInset}>
      <Icon icon={MessagesIcons.Users} size={Math.round(size * 0.5)} color={t.c.textWeak} />
    </box>
  );
});

export const teamAvatarRadius = (size: number) => Math.round(size * 0.28);

export const TeamAvatar = memo(function TeamAvatar({ id, name, size, src }: { id: string; name: string; size: number; src?: string | null }) {
  if (src) return <image src={src} fit="cover" w={size} h={size} radius={teamAvatarRadius(size)} shrink={false} />;
  return (
    <box w={size} h={size} center shrink={false} radius={teamAvatarRadius(size)} fill={hueOf(id)}>
      <text size={Math.round(size * 0.42)} weight={700} lineHeight={Math.round(size * 0.42) + 2} color={fixed.white} nowrap>
        {initialsOf(name).slice(0, 1)}
      </text>
    </box>
  );
});

export const ChannelGlyph = memo(function ChannelGlyph({ size, isPrivate, color }: { size: number; isPrivate: boolean; color: string }) {
  return <Icon icon={isPrivate ? MessagesIcons.Lock : MessagesIcons.Hash} size={size} color={color} />;
});