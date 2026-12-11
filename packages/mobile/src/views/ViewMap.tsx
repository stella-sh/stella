// A view's `<Map>` on the phone: Esri's keyless raster tiles (light or dark gray Canvas with the
// theme, labels as a layer over it), the route as SVG, pins and the user's location on top. One
// finger pans, two pinch, a double tap zooms in. While a gesture runs the drawn layer moves on the
// UI thread; when it ends the camera is committed and the layer redrawn where it landed.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { Image } from "expo-image";
import Svg, { Path } from "react-native-svg";
import {
  MAP_ATTRIBUTION,
  LABELS_UP_TO,
  cameraKey,
  clampZoom,
  initialCamera,
  latLngOf,
  mapBasemap,
  mapLatLngAt,
  mapMarkers,
  mapPaper,
  mapPoint,
  mapRoute,
  mapTiles,
  panCamera,
  routePath,
  zoomCameraAt,
  type MapCamera,
} from "@stella/views/map";
import { Text } from "../components/Text";
import { tapLight } from "../lib/haptics";
import type { Colors } from "../theme/colors";
import { fonts } from "../theme/fonts";
import { ViewIcon } from "./ViewIcon";
import { mix, radiusOf, sizeOf, type Paint } from "./view-style";

type Fire = (name: string) => ((value?: unknown) => void) | undefined;
const YOU = "#2f80ed";

/** `tiles={false}` (an inline view, which loads nothing from outside): the map's paper with its route and pins, no Esri tiles. */
export function ViewMap({ p, colors, paint, dark, fire, tiles: withTiles = true }: { p: Record<string, unknown>; colors: Colors; paint: Paint; dark: boolean; fire: Fire; tiles?: boolean }) {
  const height = typeof p.height === "number" ? p.height : 280;
  const [box, setBox] = useState({ w: 0, h: height });
  const { w, h } = box;
  const key = cameraKey(p);
  const [camera, setCamera] = useState<MapCamera | null>(null);
  const placedFor = useRef<string | null>(null);
  // The view's camera props (or what its markers fit) place the map once it has a size, and again
  // whenever they change; the user's pans and zooms in between stay.
  useEffect(() => {
    if (w <= 0 || h <= 0 || placedFor.current === key) return;
    placedFor.current = key;
    setCamera(initialCamera(p, w, h));
  }, [key, w, h]);
  const cam = camera ?? (w > 0 ? initialCamera(p, w, h) : null);

  const basemap = mapBasemap(p.basemap, dark);
  const markers = useMemo(() => mapMarkers(p.markers), [p.markers]);
  const route = useMemo(() => mapRoute(p.route), [p.route]);
  const you = latLngOf(p.userLocation);
  const selected = p.selected;
  const isChosen = (index: number) => selected !== undefined && selected !== null && Array.isArray(p.markers) && (p.markers[index] as { id?: unknown } | undefined)?.id === selected;

  // Handlers and the camera as of now, for the gesture callbacks (made once).
  const latest = useRef({ cam, w, h, markers, press: fire("onPress"), markerPress: fire("onMarkerPress"), regionChange: fire("onRegionChange") });
  latest.current = { cam, w, h, markers, press: fire("onPress"), markerPress: fire("onMarkerPress"), regionChange: fire("onRegionChange") };

  const commit = (next: MapCamera) => {
    setCamera(next);
    latest.current.regionChange?.({ center: next.center, zoom: Math.round(next.zoom * 100) / 100 });
  };
  const zoomBy = (dz: number, x = w / 2, y = h / 2) => {
    const now = latest.current.cam;
    if (now) commit(zoomCameraAt(now, w, h, clampZoom(now.zoom + dz), x, y));
  };

  // The live gesture: translation, scale and the pinch's focal point, applied to the drawn layer.
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const scale = useSharedValue(1);
  const fx = useSharedValue(0);
  const fy = useSharedValue(0);
  // Once a committed camera renders, the layer's transform goes back to none, before that frame shows.
  useLayoutEffect(() => {
    tx.value = 0;
    ty.value = 0;
    scale.value = 1;
  }, [camera]);

  const gesture = useMemo(() => {
    const end = (dx: number, dy: number, s: number, ax: number, ay: number) => {
      const { cam: now, w: W, h: H } = latest.current;
      if (!now) return;
      const moved = panCamera(now, H, dx, dy);
      commit(s === 1 ? moved : zoomCameraAt(moved, W, H, clampZoom(now.zoom + Math.log2(s)), ax + dx, ay + dy));
    };
    const pan = Gesture.Pan()
      .maxPointers(2)
      .minDistance(4)
      .onUpdate((e) => {
        tx.value = e.translationX;
        ty.value = e.translationY;
      })
      .onEnd(() => {
        runOnJS(end)(tx.value, ty.value, scale.value, fx.value, fy.value);
      });
    const pinch = Gesture.Pinch()
      .onStart((e) => {
        fx.value = e.focalX;
        fy.value = e.focalY;
      })
      .onUpdate((e) => {
        scale.value = e.scale;
      })
      .onEnd(() => {
        runOnJS(end)(tx.value, ty.value, scale.value, fx.value, fy.value);
      });
    const tapAt = (x: number, y: number) => {
      const { cam: now, w: W, h: H, markers: pins, press, markerPress } = latest.current;
      if (!now) return;
      // A pin under the finger (within its dot, or its label when shown) takes the tap.
      if (markerPress) {
        let best = -1;
        let gap = 22;
        for (const m of pins) {
          const at = mapPoint(now, W, H, m);
          const d = Math.hypot(at.x - x, at.y - y);
          if (d < gap) {
            gap = d;
            best = m.index;
          }
        }
        if (best >= 0) {
          tapLight();
          markerPress(best);
          return;
        }
      }
      press?.(mapLatLngAt(now, W, H, x, y));
    };
    const tap = Gesture.Tap()
      .maxDuration(250)
      .onEnd((e, ok) => {
        if (ok) runOnJS(tapAt)(e.x, e.y);
      });
    const double = Gesture.Tap()
      .numberOfTaps(2)
      .onEnd((e, ok) => {
        if (ok) runOnJS(zoomAt)(e.x, e.y);
      });
    return Gesture.Race(Gesture.Simultaneous(pan, pinch), Gesture.Exclusive(double, tap));
  }, []);
  function zoomAt(x: number, y: number) {
    const { cam: now, w: W, h: H } = latest.current;
    if (now) commit(zoomCameraAt(now, W, H, clampZoom(now.zoom + 1), x, y));
  }

  const layer = useAnimatedStyle(() => ({
    transform: [
      { translateX: (fx.value - w / 2) * (1 - scale.value) + tx.value },
      { translateY: (fy.value - h / 2) * (1 - scale.value) + ty.value },
      { scale: scale.value },
    ],
  }));

  const r = radiusOf(p.radius) ?? 14;
  const width = sizeOf(p.width);
  const accent = colors.accent;
  const routeColor = paint(p.routeColor) ?? accent;
  const ring = dark ? "#0d0f12" : "#ffffff";
  const tiles = cam && withTiles ? mapTiles(cam, w, h, basemap) : [];
  const back = cam && withTiles ? mapTiles(cam, w, h, basemap, Math.max(0, Math.round(cam.zoom) - 1), false) : [];
  const tile = (key: string, url: string, t: { left: number; top: number; size: number }) => (
    <Image key={key} source={{ uri: url }} cachePolicy="memory-disk" transition={120} recyclingKey={key} style={{ position: "absolute", left: t.left, top: t.top, width: t.size + 0.5, height: t.size + 0.5 }} />
  );

  return (
    <View
      style={{ alignSelf: width === undefined ? "stretch" : undefined, width, height, borderRadius: r, overflow: "hidden", backgroundColor: mapPaper(basemap), borderWidth: 1, borderColor: colors.border }}
      onLayout={(e) => setBox({ w: Math.floor(e.nativeEvent.layout.width), h: Math.floor(e.nativeEvent.layout.height) })}
      accessibilityRole="image"
      accessibilityLabel={markers.length ? `Map: ${markers.map((m) => m.label).filter(Boolean).join(", ")}` : "Map"}
    >
      {cam ? (
        <GestureDetector gesture={gesture}>
          <View style={{ flex: 1 }}>
            <Animated.View style={[{ position: "absolute", left: 0, top: 0, width: w, height: h }, layer]} pointerEvents="none">
              {back.map((t) => tile(`b${t.key}`, t.url, t))}
              {tiles.map((t) => tile(t.key, t.url, t))}
              {tiles.map((t) => (t.labels ? tile(`l${t.key}`, t.labels, t) : null))}
              {route.length > 1 ? (
                <Svg width={w} height={h} style={{ position: "absolute", left: 0, top: 0 }}>
                  <Path d={routePath(cam, w, h, route)} stroke={ring} strokeWidth={7} strokeLinecap="round" strokeLinejoin="round" fill="none" opacity={0.9} />
                  <Path d={routePath(cam, w, h, route)} stroke={routeColor} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                </Svg>
              ) : null}
              {you
                ? (() => {
                    const at = mapPoint(cam, w, h, you);
                    return (
                      <View style={{ position: "absolute", left: at.x - 14, top: at.y - 14, width: 28, height: 28, borderRadius: 14, backgroundColor: mix(YOU, 22, "transparent"), alignItems: "center", justifyContent: "center" }}>
                        <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: YOU, borderWidth: 2.5, borderColor: ring }} />
                      </View>
                    );
                  })()
                : null}
              {markers.map((m) => {
                const at = mapPoint(cam, w, h, m);
                if (at.x < -80 || at.y < -40 || at.x > w + 80 || at.y > h + 40) return null;
                const chosen = isChosen(m.index);
                const color = paint(m.color) ?? accent;
                const size = m.icon ? (chosen ? 30 : 24) : chosen ? 18 : 14;
                const showLabel = !!m.label && (chosen || markers.length <= LABELS_UP_TO);
                return (
                  <View key={`m${m.index}`} style={{ position: "absolute", left: at.x - size / 2, top: at.y - size / 2, flexDirection: "row", alignItems: "center", gap: 6, zIndex: chosen ? 2 : 1 }}>
                    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, borderWidth: 2, borderColor: ring, alignItems: "center", justifyContent: "center", boxShadow: "0px 1px 3px rgba(0,0,0,0.3)" }}>
                      {m.icon ? <ViewIcon name={m.icon} size={size * 0.55} color="#ffffff" /> : null}
                    </View>
                    {showLabel ? (
                      <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: mix(colors.background, 88, "transparent") }}>
                        <Text style={{ fontFamily: chosen ? fonts.sans.semiBold : fonts.sans.medium, fontSize: 12, color: colors.text }} numberOfLines={1}>
                          {m.label}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </Animated.View>
          </View>
        </GestureDetector>
      ) : null}
      {/* Pins for screen readers: each one pressable by name. */}
      {latest.current.markerPress
        ? markers.map((m) => (
            <Pressable key={`a${m.index}`} accessible accessibilityRole="button" accessibilityLabel={m.label ?? `Pin ${m.index + 1}`} onPress={() => latest.current.markerPress?.(m.index)} style={{ position: "absolute", width: 1, height: 1, opacity: 0 }} />
          ))
        : null}
      <View style={{ position: "absolute", right: 8, top: 8, borderRadius: 10, overflow: "hidden", backgroundColor: mix(colors.background, 92, "transparent"), borderWidth: 1, borderColor: colors.border }}>
        <Pressable onPress={() => zoomBy(1)} accessibilityRole="button" accessibilityLabel="Zoom in" hitSlop={4} style={({ pressed }) => ({ width: 34, height: 34, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.5 : 1 })}>
          <ViewIcon name="plus" size={16} color={colors.text} />
        </Pressable>
        <View style={{ height: 1, backgroundColor: colors.border }} />
        <Pressable onPress={() => zoomBy(-1)} accessibilityRole="button" accessibilityLabel="Zoom out" hitSlop={4} style={({ pressed }) => ({ width: 34, height: 34, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.5 : 1 })}>
          <ViewIcon name="minus" size={16} color={colors.text} />
        </Pressable>
      </View>
      {withTiles ? (<View pointerEvents="none" style={{ position: "absolute", right: 0, bottom: 0, paddingHorizontal: 5, paddingVertical: 1, borderTopLeftRadius: 4, backgroundColor: mix(colors.background, 70, "transparent") }}>
        <Text style={{ fontFamily: fonts.sans.regular, fontSize: 9, lineHeight: 12, color: colors.textMuted }}>{MAP_ATTRIBUTION}</Text>
      </View>) : null}
    </View>
  );
}
