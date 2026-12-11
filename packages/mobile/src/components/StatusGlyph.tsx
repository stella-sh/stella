import { useEffect } from "react";
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";

export type StatusGlyphKind = "working" | "done" | "pending" | "skipped" | "error";

/**
 * Lightweight 1.5px-stroke status glyphs shared across the mobile activity sheet, step checklists and task rows,
 * matching desktop/web Stella's refined icon weight instead of heavy circled icons.
 */
export function StatusGlyph({
  kind,
  size = 14,
  color,
  opacity = 1,
}: {
  kind: StatusGlyphKind;
  size?: number;
  color: string;
  opacity?: number;
}) {
  const spin = useSharedValue(0);

  useEffect(() => {
    if (kind !== "working") {
      cancelAnimation(spin);
      spin.value = 0;
      return;
    }
    spin.value = 0;
    spin.value = withRepeat(withTiming(360, { duration: 1400, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(spin);
  }, [kind, spin]);

  const spinStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${spin.value}deg` }],
  }));

  if (kind === "working") {
    return (
      <Animated.View style={[{ width: size, height: size, opacity }, spinStyle]}>
        <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <Circle cx="12" cy="12" r="7.5" stroke={color} strokeWidth={1.5} strokeOpacity={0.22} />
          <Path d="M12 4.5a7.5 7.5 0 0 1 7.5 7.5" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
        </Svg>
      </Animated.View>
    );
  }

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ opacity }}>
      {kind === "done" ? (
        <Path
          d="m6.25 12.5 3.75 3.75 7.75-8.5"
          stroke={color}
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : kind === "pending" ? (
        <Circle cx="12" cy="12" r="6.25" stroke={color} strokeWidth={1.4} />
      ) : kind === "skipped" ? (
        <Path d="M8 12h8" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
      ) : (
        <>
          <Circle cx="12" cy="12" r="7.5" stroke={color} strokeWidth={1.5} />
          <Path d="M12 8.25v4.25" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
          <Circle cx="12" cy="15.75" r="0.85" fill={color} />
        </>
      )}
    </Svg>
  );
}
