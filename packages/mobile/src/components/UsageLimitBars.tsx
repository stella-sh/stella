import { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import {
  PLAN_CATALOG,
  normalizeBillingPlan,
  usageLimitShares,
  type UsageLimitShare,
} from "@stella/contracts/billing-plans";
import { formatResetWhen, formatUsedShare } from "@stella/contracts/billing-usage-copy";
import { Text } from "./Text";
import { useColors, useTheme } from "../theme/theme-context";
import { fonts } from "../theme/fonts";
import { fadeHex } from "../theme/oklch";
import { useLocale, useT } from "../i18n";

/**
 * Percent used of each of the plan's limits, exact from real cost: the monthly
 * allowance (Free's one-time one), then the 5-hour and weekly limits, each with
 * when it resets.
 */
export function UsageLimitBars({ status, compact = false }: { status: BillingStatus; compact?: boolean }) {
  const colors = useColors();
  const { isDark } = useTheme();
  const t = useT();
  const locale = useLocale();
  const styles = useMemo(() => makeStyles(colors, isDark, compact), [colors, isDark, compact]);
  const usage = status.usage;
  if (!usage || status.usagePolicy.kind !== "managed_cost") return null;
  const hours = PLAN_CATALOG[normalizeBillingPlan(status.plan)].budget.rollingWindowHours;
  const now = Date.now();
  const reserved = Number.isFinite(usage.reservedUsd) ? usage.reservedUsd : 0;

  const label = (limit: UsageLimitShare) =>
    limit.kind === "lifetime"
      ? t("billing.v3.mobile.usageOneTime")
      : limit.kind === "monthly"
        ? t("billing.v3.mobile.usageRow")
        : limit.kind === "rolling"
          ? t("billing.v3.usage.rolling", { hours })
          : t("billing.v3.usage.weekly");
  const foot = (limit: UsageLimitShare) =>
    limit.kind === "lifetime"
      ? t("billing.v3.usage.oneTimeNote")
      : limit.kind !== "monthly" && !(limit.share > 0)
        ? t("billing.v3.usage.startsNext")
        : typeof limit.resetsAt === "number" && limit.resetsAt > 0
          ? t("billing.v3.usage.resets", { date: formatResetWhen(limit.resetsAt, now, locale) })
          : "";

  return (
    <View style={styles.list}>
      {usageLimitShares(usage).map((limit) => {
        const pct = Math.min(100, Math.max(0, limit.share * 100));
        const limitUsd =
          limit.kind === "lifetime" ? (usage.lifetimeLimitUsd ?? 0) : limit.kind === "monthly" ? usage.monthlyLimitUsd : 0;
        const heldPct = limitUsd > 0 && reserved > 0 ? Math.min(100 - pct, (reserved / limitUsd) * 100) : 0;
        const percentText = formatUsedShare(limit.share, locale);
        const footText = foot(limit);
        return (
          <View key={limit.kind} style={styles.row} testID={`usage-limit-${limit.kind}`}>
            <View style={styles.head}>
              <Text style={styles.label}>{label(limit)}</Text>
              <Text style={styles.value}>{t("billing.v3.usage.percentUsed", { percent: percentText })}</Text>
            </View>
            <View
              style={styles.track}
              accessibilityRole="progressbar"
              accessibilityLabel={label(limit)}
              accessibilityValue={{ min: 0, max: 100, now: Math.round(pct) }}
            >
              <View style={[styles.fill, { width: `${pct}%` }]} />
              {heldPct > 0 ? <View style={[styles.held, { width: `${heldPct}%` }]} /> : null}
            </View>
            {footText ? <Text style={styles.foot}>{footText}</Text> : null}
          </View>
        );
      })}
    </View>
  );
}

const makeStyles = (colors: ReturnType<typeof useColors>, isDark: boolean, compact: boolean) =>
  StyleSheet.create({
    list: { gap: compact ? 12 : 16 },
    row: { gap: 6 },
    head: {
      alignItems: "baseline",
      flexDirection: "row",
      gap: 12,
      justifyContent: "space-between",
    },
    label: {
      color: colors.textMuted,
      flexShrink: 1,
      fontFamily: fonts.sans.semiBold,
      fontSize: compact ? 14 : 15,
    },
    value: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: compact ? 14 : 15,
      fontVariant: ["tabular-nums"],
      textAlign: "right",
    },
    track: {
      backgroundColor: fadeHex(colors.text, isDark ? 0.14 : 0.09),
      borderRadius: 2.5,
      flexDirection: "row",
      height: 5,
      overflow: "hidden",
    },
    fill: { backgroundColor: colors.text, height: "100%" },
    held: { backgroundColor: colors.textMuted, height: "100%", opacity: 0.45 },
    foot: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 13,
    },
  });
