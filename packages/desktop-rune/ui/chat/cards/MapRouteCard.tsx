import { useMemo, useState } from "react";
import { appleMapsUrl, mapsEmbedUrl, type MapRouteArtifact as MapArtifact } from "@stella/contracts/map-artifact";
import { useI18n, type useT, type useTPlural } from "@/shared/i18n";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { regionUsesMiles } from "@/shared/lib/regional-units";
import { Button, Icon, Icons } from "../../kit";
import { APP_TRACKING, derive, mixOklch, radius, useTokens, fontSize } from "../../theme";
import { rune } from "../engine";

type Translate = ReturnType<typeof useT>;
type TranslatePlural = ReturnType<typeof useTPlural>;

const MODE_LABEL_KEYS = {
  driving: "app.chat.mapCard.modeDriving",
  walking: "app.chat.mapCard.modeWalking",
  cycling: "app.chat.mapCard.modeCycling",
  transit: "app.chat.mapCard.modeTransit",
} as const;

const unitText = (locale: string, value: number, unit: "meter" | "kilometer" | "foot" | "mile" | "hour" | "minute", digits = 0) => {
  try {
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: digits }).format(value);
  } catch {
    return `${value.toFixed(digits)} ${unit}`;
  }
};

const formatDistance = (meters: number, locale: string) => {
  if (!Number.isFinite(meters) || meters <= 0) return "";
  if (regionUsesMiles()) {
    const miles = meters / 1609.344;
    if (miles < 0.1) return unitText(locale, Math.round(meters * 3.28084), "foot");
    return unitText(locale, miles, "mile", miles >= 100 ? 0 : 1);
  }
  if (meters < 1000) return unitText(locale, Math.round(meters), "meter");
  const km = meters / 1000;
  return unitText(locale, km, "kilometer", km >= 100 ? 0 : 1);
};

const formatDuration = (seconds: number, locale: string) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return unitText(locale, Math.max(minutes, 1), "minute");
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${unitText(locale, hours, "hour")} ${unitText(locale, rest, "minute")}` : unitText(locale, hours, "hour");
};

const cardTitle = (map: MapArtifact, tPlural: TranslatePlural) => {
  if (map.title) return map.title;
  if (map.route) {
    const origin = map.markers.find((m) => m.id === map.route?.originId);
    const destination = map.markers.find((m) => m.id === map.route?.destinationId);
    if (origin && destination) return `${origin.name} → ${destination.name}`;
  }
  if (map.markers.length === 1) return map.markers[0]!.name;
  return tPlural("app.chat.mapCard.placesCount", map.markers.length);
};

const cardSummary = (map: MapArtifact, t: Translate, tPlural: TranslatePlural, locale: string) => {
  if (map.route) return [t(MODE_LABEL_KEYS[map.route.mode]), formatDistance(map.route.distanceMeters, locale), formatDuration(map.route.durationSeconds, locale)].filter(Boolean).join(" · ");
  return tPlural("app.chat.mapCard.placesCount", map.markers.length);
};

const MapCard = ({ map }: { map: MapArtifact }) => {
  const { t, tPlural, locale } = useI18n();
  const tokens = useTokens();
  const [frameFailed, setFrameFailed] = useState(false);
  const selfHosted = useSelfHostedServer();
  const mode = tokens.dark ? "dark" : "light";
  const embedUrl = useMemo(() => mapsEmbedUrl(map, { mode, siteBaseUrl: import.meta.env.VITE_STELLA_WEB_URL?.trim() || undefined }), [map, mode]);
  const handoffUrl = useMemo(() => appleMapsUrl(map), [map]);
  const title = cardTitle(map, tPlural);
  const summary = cardSummary(map, t, tPlural, locale);
  const look = derive(tokens, "map-route-card", (k) => ({ frame: mixOklch(k.c.foreground, 6, "transparent") }));
  const offline = (children: React.ReactNode) => (
    <row absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center gap={6} role="status">
      {children}
    </row>
  );
  return (
    <col w="full" maxW={560} radius={radius["2xl"]} clip={radius["2xl"]} fill={tokens.c.surfaceInset} border={tokens.c.border}>
      <col w="full" pt={1} px={1}>
        <box w="full" h={selfHosted ? 72 : 280} fill={look.frame}>
          {selfHosted ? (
            offline(
              <text size={fontSize.sm} color={tokens.c.textWeak}>
                {map.markers.map((marker) => marker.name).join(" · ")}
              </text>,
            )
          ) : frameFailed ? (
            offline(
              <>
                <Icon icon={Icons.stella.AlertCircle} size={15} color={tokens.c.textMuted} />
                <text size={fontSize.sm} color={tokens.c.textWeak}>
                  {t("app.chat.mapCard.previewFailed")}
                </text>
              </>,
            )
          ) : (
            <webview absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} corners={[radius["2xl"] - 1, radius["2xl"] - 1, 0, 0]} url={embedUrl} label={t("app.chat.mapCard.frameTitle", { title })} onError={() => setFrameFailed(true)} />
          )}
        </box>
      </col>
      <row align="center" justify="between" gap={12} py={9} px={12 + 1} pb={9 + 1} borderSides={[1, 0, 0, 0]} border={tokens.c.border}>
        <row align="end" gap={8} minW={0} shrink>
          <text size={fontSize.base} weight={600} tracking={APP_TRACKING} color={tokens.c.textStrong} title={title} minW={0} nowrap truncate>
            {title}
          </text>
          <text size={fontSize.sm} tracking={APP_TRACKING} color={tokens.c.textWeak} nowrap shrink={false}>
            {summary}
          </text>
        </row>
        <Button size="sm" role="link" iconRight={Icons.stella.ExternalLink} title={t("app.chat.mapCard.appleMapsTitle")} onPress={() => void rune().shell.openExternal(handoffUrl)}>
          {t("app.chat.mapCard.appleMapsLabel")}
        </Button>
      </row>
    </col>
  );
};

export const MapRouteCards = ({ cards }: { cards: { id: string; map: MapArtifact }[] }) => {
  if (cards.length === 0) return null;
  return (
    <col w="full" maxW="full" gap={10} mt={12}>
      {cards.map((card) => (
        <MapCard key={card.id} map={card.map} />
      ))}
    </col>
  );
};
