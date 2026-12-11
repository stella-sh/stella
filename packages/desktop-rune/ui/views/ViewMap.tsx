// A view's `<Map>`: Esri's keyless raster tiles (the light or dark gray Canvas with the theme, labels
// as a layer over it) drawn as images, with the route as a vector, pins and the user's location on top. Drag pans, the wheel
// zooms once the map has been pressed (so a page scrolling past it never gets caught), a double
// press or the buttons zoom too. The same file draws on the web through the DOM host.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  MAP_ATTRIBUTION,
  cameraKey,
  clampZoom,
  initialCamera,
  LABELS_UP_TO,
  latLngOf,
  mapBasemap,
  mapLatLngAt,
  mapMarkers,
  mapPaper,
  mapPoint,
  mapRoute,
  mapTiles,
  panCamera,
  project,
  routePath,
  zoomCameraAt,
  type MapCamera,
} from "@stella/views/map";
import { Icon, Icons } from "../kit";
import { fontSize, look, mix, radius as radii, useTokens, fixed } from "../theme";
import type { SurfacePointer, SurfaceWheel } from "../rune";
import { iconNamed, type Paint } from "./ViewRenderer";

const LABEL = look(fontSize.xs, 500, { lh: 1.3 });
const RADIUS: Record<string, number> = { sm: radii.sm, md: radii.md, lg: radii.lg, xl: radii.xl, full: radii.full };
/** A press that moves less than this is a press, not a pan. */
const TAP_SLOP = 4;

type Fire = (name: string) => ((value?: unknown) => void) | undefined;

type RoutePathList = Array<{ d: string; stroke: string; strokeWidth: number; cap: "round"; opacity?: number }>;

/** Memoized static vector layer so pure pan translates the wrapper `<box>` without re-serializing `paths`. */
const MapRouteVector = memo(function MapRouteVector({ w, h, paths }: { w: number; h: number; paths: RoutePathList }) {
  return <vector w={w} h={h} viewBox={[w, h]} inert paths={paths} />;
});

type PlacedMarker = {
  index: number;
  left: number;
  top: number;
  size: number;
  chosen: boolean;
  color: string;
  icon: ReturnType<typeof iconNamed>;
  label: string | undefined;
  showLabel: boolean;
};

/** Memoized marker layer anchored to a pan origin so pure pan moves one wrapper `<box>` instead of every pin. */
const MapMarkersLayer = memo(function MapMarkersLayer({
  id,
  items,
  ring,
  labelFill,
  foreground,
  shadowSm,
  markerPress,
}: {
  id: string;
  items: readonly PlacedMarker[];
  ring: string;
  labelFill: string;
  foreground: string;
  shadowSm: ReturnType<typeof useTokens>["shadow"]["sm"];
  markerPress?: (value?: unknown) => void;
}) {
  return (
    <>
      {items.map((m) => (
        <row
          key={`m${m.index}`}
          id={`${id}-m${m.index}`}
          absolute={{ left: m.left, top: m.top }}
          gap={6}
          align="center"
          raise={m.chosen ? 2 : 1}
          {...(markerPress ? { onPress: () => markerPress(m.index), cursor: "pointer" as const } : {})}
          {...(m.label && !m.showLabel ? { title: m.label } : {})}
        >
          <box w={m.size} h={m.size} radius={radii.full} fill={m.color} border={ring} borderWidth={2} shadows={shadowSm} center>
            {m.icon ? <Icon icon={m.icon} size={m.size * 0.55} color={fixed.white} /> : null}
          </box>
          {m.showLabel ? (
            <col px={6} py={2} radius={radii.sm} fill={labelFill} shadows={shadowSm}>
              <text {...LABEL} weight={m.chosen ? 600 : 500} color={foreground} nowrap>
                {m.label}
              </text>
            </col>
          ) : null}
        </row>
      ))}
    </>
  );
});

/** `tiles={false}` (an inline view, which loads nothing from outside): the map's paper with its route and pins, no Esri tiles. */
export function ViewMap({ id, p, paint, fire, tiles: withTiles = true }: { id: string; p: Record<string, unknown>; paint: Paint; fire: Fire; tiles?: boolean }) {
  const t = useTokens();
  const height = typeof p.height === "number" ? p.height : 280;
  const [w, setW] = useState(0);
  const [h, setH] = useState(height);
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

  const basemap = mapBasemap(p.basemap, t.dark);
  const markers = useMemo(() => mapMarkers(p.markers), [p.markers]);
  const route = useMemo(() => mapRoute(p.route), [p.route]);
  const you = latLngOf(p.userLocation);
  const selected = p.selected;
  const press = fire("onPress");
  const markerPress = fire("onMarkerPress");
  const regionChange = fire("onRegionChange");

  const [engaged, setEngaged] = useState(false);
  const drag = useRef<{ x: number; y: number; camera: MapCamera; moved: boolean } | null>(null);
  const latest = useRef(cam);
  latest.current = cam;
  const settle = (next: MapCamera) => regionChange?.({ center: next.center, zoom: Math.round(next.zoom * 100) / 100 });
  const zoomBy = (dz: number, x = w / 2, y = h / 2) => {
    const now = latest.current;
    if (!now) return;
    const next = zoomCameraAt(now, w, h, clampZoom(now.zoom + dz), x, y);
    setCamera(next);
    return next;
  };
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (settleTimer.current && clearTimeout(settleTimer.current)), []);

  const onPointer = (e: SurfacePointer) => {
    const now = latest.current;
    if (!now) return;
    if (e.kind === "down") {
      if (e.button !== "left") return;
      setEngaged(true);
      drag.current = { x: e.x, y: e.y, camera: now, moved: false };
      if (e.clicks === 2) {
        drag.current = null;
        const next = zoomBy(1, e.x, e.y);
        if (next) settle(next);
      }
      return;
    }
    if (e.kind === "leave") {
      setEngaged(false);
      return;
    }
    const d = drag.current;
    if (!d) return;
    const dx = e.x - d.x;
    const dy = e.y - d.y;
    if (e.kind === "move") {
      if (!d.moved && Math.hypot(dx, dy) < TAP_SLOP) return;
      d.moved = true;
      setCamera(panCamera(d.camera, h, dx, dy));
      return;
    }
    // up
    drag.current = null;
    if (d.moved) settle(panCamera(d.camera, h, dx, dy));
    else press?.(mapLatLngAt(now, w, h, e.x, e.y));
  };
  const onWheel = (e: SurfaceWheel) => {
    const pinch = e.mods?.ctrl || e.mods?.meta;
    const dz = e.mode === "line" ? e.dy * 0.4 : e.dy / (pinch ? 60 : 240);
    if (!dz) return;
    zoomBy(dz, e.x, e.y);
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => latest.current && settle(latest.current), 250);
  };

  const r = typeof p.radius === "number" ? p.radius : typeof p.radius === "string" ? (RADIUS[p.radius] ?? radii.lg) : radii.lg;
  const width = typeof p.width === "number" || p.width === "full" || (typeof p.width === "string" && /%$/u.test(p.width)) ? (p.width as number | "full") : "full";
  const accent = t.c.interactive;
  const routeColor = paint(p.routeColor) ?? accent;
  const ring = t.c.background;
  // Hoist OKLCH theme mixes once per theme instead of per-marker on every pan frame.
  const mapColors = useMemo(
    () => ({
      youHalo: mix(accent, 22, "transparent"),
      labelFill: mix(t.c.background, 88, "transparent"),
      ctrlFill: mix(t.c.background, 92, "transparent"),
      ctrlHover: mix(t.c.foreground, 6, "transparent"),
      attrFill: mix(t.c.background, 70, "transparent"),
    }),
    [t],
  );
  const mapLabel = useMemo(
    () => (markers.length ? `Map: ${markers.map((m) => m.label).filter(Boolean).join(", ")}` : "Map"),
    [markers],
  );

  const tiles = useMemo(() => (cam && withTiles ? mapTiles(cam, w, h, basemap) : []), [cam, withTiles, w, h, basemap]);
  const backTiles = useMemo(() => {
    if (!cam || !withTiles) return [];
    const baseZoom = Math.round(cam.zoom);
    if (baseZoom <= 0) return [];
    return mapTiles({ center: cam.center, zoom: cam.zoom }, w, h, basemap, baseZoom - 1, false);
  }, [cam, withTiles, w, h, basemap]);

  // Pure-pan GPU translation for the route vector & marker layer: at fixed zoom & size, Web Mercator
  // shifts linearly by (dx, dy) as long as (a) no culled route/marker outside the cached margin can
  // enter the viewport and (b) no point crosses the ±halfWorld longitude wrap seam. Otherwise re-anchor.
  type RouteCache = {
    zoom: number;
    w: number;
    h: number;
    route: typeof route;
    ring: string;
    routeColor: string;
    centerPx: { x: number; y: number };
    padW: number;
    padH: number;
    vw: number;
    vh: number;
    safeDx: number;
    safeDy: number;
    paths: RoutePathList;
  };
  const routeCache = useRef<RouteCache | null>(null);
  const routeLayer = useMemo(() => {
    if (!cam || route.length <= 1) return null;
    const prev = routeCache.current;
    const worldW = 256 * Math.pow(2, cam.zoom);
    const halfWorld = worldW * 0.5;
    const curCenter = project(cam.center, cam.zoom);
    if (prev && prev.zoom === cam.zoom && prev.w === w && prev.h === h && prev.route === route && prev.ring === ring && prev.routeColor === routeColor) {
      let dx = prev.centerPx.x - curCenter.x;
      if (dx > halfWorld) dx -= worldW;
      else if (dx < -halfWorld) dx += worldW;
      const dy = prev.centerPx.y - curCenter.y;
      if (prev.safeDx > 0 && prev.safeDy > 0 && Math.abs(dx) < prev.safeDx && Math.abs(dy) < prev.safeDy) {
        return { dx, dy, padW: prev.padW, padH: prev.padH, vw: prev.vw, vh: prev.vh, paths: prev.paths };
      }
    }
    // Check longitude distance to the ±halfWorld wrap seam before enabling pan translation reuse.
    let maxAbsRelX = 0;
    for (let i = 0; i < route.length; i++) {
      const pt = project(route[i]!, cam.zoom);
      let rx = pt.x - curCenter.x;
      if (rx > halfWorld) rx -= worldW;
      else if (rx < -halfWorld) rx += worldW;
      const arx = Math.abs(rx);
      if (arx > maxAbsRelX) maxAbsRelX = arx;
    }
    // Expand the `<vector>` box by (padW, padH) around the viewport so newly revealed route segments
    // inside the pan window are neither culled by `routePath` nor clipped by the `<vector>` bounds.
    const wantPadW = Math.max(Math.round(w * 0.5), 240);
    const wantPadH = Math.max(Math.round(h * 0.5), 200);
    const safeDx = Math.min(wantPadW - 16, halfWorld - maxAbsRelX - 16);
    const safeDy = wantPadH - 16;
    const reusable = safeDx > 0 && safeDy > 0;
    const padW = reusable ? wantPadW : 0;
    const padH = reusable ? wantPadH : 0;
    const vw = w + padW * 2;
    const vh = h + padH * 2;
    const d = routePath(cam, vw, vh, route);
    const paths: RoutePathList = [
      { d, stroke: ring, strokeWidth: 7, cap: "round" as const, opacity: 0.9 },
      { d, stroke: routeColor, strokeWidth: 4, cap: "round" as const },
    ];
    routeCache.current = {
      zoom: cam.zoom,
      w,
      h,
      route,
      ring,
      routeColor,
      centerPx: curCenter,
      padW,
      padH,
      vw,
      vh,
      safeDx: reusable ? safeDx : 0,
      safeDy: reusable ? safeDy : 0,
      paths,
    };
    return { dx: 0, dy: 0, padW, padH, vw, vh, paths };
  }, [cam, w, h, route, ring, routeColor]);

  type MarkerCache = {
    zoom: number;
    w: number;
    h: number;
    markers: typeof markers;
    rawMarkers: unknown;
    selected: unknown;
    paint: Paint;
    accent: string;
    centerPx: { x: number; y: number };
    safeDx: number;
    safeDy: number;
    items: PlacedMarker[];
  };
  const markerCache = useRef<MarkerCache | null>(null);
  const markerLayer = useMemo(() => {
    if (!cam || markers.length === 0) return null;
    const prev = markerCache.current;
    const worldW = 256 * Math.pow(2, cam.zoom);
    const halfWorld = worldW * 0.5;
    const curCenter = project(cam.center, cam.zoom);
    if (
      prev &&
      prev.zoom === cam.zoom &&
      prev.w === w &&
      prev.h === h &&
      prev.markers === markers &&
      prev.rawMarkers === p.markers &&
      prev.selected === selected &&
      prev.paint === paint &&
      prev.accent === accent
    ) {
      let dx = prev.centerPx.x - curCenter.x;
      if (dx > halfWorld) dx -= worldW;
      else if (dx < -halfWorld) dx += worldW;
      const dy = prev.centerPx.y - curCenter.y;
      if (prev.safeDx > 0 && prev.safeDy > 0 && Math.abs(dx) < prev.safeDx && Math.abs(dy) < prev.safeDy) {
        return { dx, dy, items: prev.items };
      }
    }
    const padX = Math.min(Math.max(w * 0.5, 240), Math.max(80, halfWorld - w * 0.5 - 16));
    const padY = Math.max(h * 0.5, 200);
    const items: PlacedMarker[] = [];
    const rawArr = Array.isArray(p.markers) ? p.markers : null;
    let maxAbsRelX = 0;
    let hasCulled = false;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i]!;
      const mp = project(m, cam.zoom);
      let rx = mp.x - curCenter.x;
      if (rx > halfWorld) rx -= worldW;
      else if (rx < -halfWorld) rx += worldW;
      const arx = Math.abs(rx);
      if (arx > maxAbsRelX) maxAbsRelX = arx;
      const atX = w * 0.5 + rx;
      const atY = h * 0.5 + (mp.y - curCenter.y);
      if (atX < -padX || atY < -padY || atX > w + padX || atY > h + padY) {
        hasCulled = true;
        continue;
      }
      const chosen = selected !== undefined && selected !== null && (rawArr ? (rawArr[m.index] as { id?: unknown } | undefined)?.id === selected : false);
      const color = paint(m.color) ?? accent;
      const icon = m.icon ? iconNamed(m.icon) : null;
      const size = icon ? (chosen ? 30 : 24) : chosen ? 18 : 14;
      const showLabel = !!m.label && (chosen || markers.length <= LABELS_UP_TO);
      items.push({ index: m.index, left: atX - size / 2, top: atY - size / 2, size, chosen, color, icon, label: m.label, showLabel });
    }
    const cullSafeX = hasCulled ? padX - 88 : Infinity;
    const cullSafeY = hasCulled ? padY - 48 : Infinity;
    const safeDx = Math.min(cullSafeX, halfWorld - maxAbsRelX - 16);
    const safeDy = cullSafeY;
    markerCache.current = { zoom: cam.zoom, w, h, markers, rawMarkers: p.markers, selected, paint, accent, centerPx: curCenter, safeDx, safeDy, items };
    return { dx: 0, dy: 0, items };
  }, [cam, w, h, markers, p.markers, selected, paint, accent]);

  const body = cam ? (
    <>
      {/* The tile zoom below the one shown, under it: what the map last drew stays while new tiles load. */}
      {backTiles.map((tile) => (
        <image key={`b${tile.key}`} src={tile.url} fit="stretch" absolute={{ left: tile.left, top: tile.top }} w={tile.size + 0.5} h={tile.size + 0.5} inert />
      ))}
      {tiles.map((tile) => (
        <image key={tile.key} src={tile.url} fit="stretch" absolute={{ left: tile.left, top: tile.top }} w={tile.size + 0.5} h={tile.size + 0.5} inert />
      ))}
      {/* Labels after every base tile, so a neighbour's base never covers a name that crosses into it. */}
      {tiles.map((tile) => (tile.labels ? <image key={`l${tile.key}`} src={tile.labels} fit="stretch" absolute={{ left: tile.left, top: tile.top }} w={tile.size} h={tile.size} inert /> : null))}
      <surface id={`${id}-input`} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} touch="none" cursor={drag.current?.moved ? "grabbing" : "grab"} onPointer={onPointer} {...(engaged ? { onWheel } : {})} />
      {routeLayer ? (
        <box absolute={{ left: routeLayer.dx - routeLayer.padW, top: routeLayer.dy - routeLayer.padH }} w={routeLayer.vw} h={routeLayer.vh} inert>
          <MapRouteVector w={routeLayer.vw} h={routeLayer.vh} paths={routeLayer.paths} />
        </box>
      ) : null}
      {you
        ? (() => {
            const at = mapPoint(cam, w, h, you);
            return (
              <box absolute={{ left: at.x - 14, top: at.y - 14 }} w={28} h={28} radius={radii.full} fill={mapColors.youHalo} center inert>
                <box w={14} h={14} radius={radii.full} fill={accent} border={ring} borderWidth={2.5} shadows={t.shadow.sm} />
              </box>
            );
          })()
        : null}
      {markerLayer ? (
        <box absolute={{ left: markerLayer.dx, top: markerLayer.dy }} w={0} h={0}>
          <MapMarkersLayer
            id={id}
            items={markerLayer.items}
            ring={ring}
            labelFill={mapColors.labelFill}
            foreground={t.c.foreground}
            shadowSm={t.shadow.sm}
            markerPress={markerPress}
          />
        </box>
      ) : null}
      <col absolute={{ right: 8, top: 8 }} raise={3} radius={radii.md} fill={mapColors.ctrlFill} border={t.c.border} shadows={t.shadow.sm} clip={radii.md}>
        <box id={`${id}-zoom-in`} w={28} h={28} center cursor="pointer" hoverFill={mapColors.ctrlHover} role="button" label="Zoom in" onPress={() => zoomBy(1)}>
          <Icon icon={Icons.stella.Plus} size={14} color={t.c.foreground} />
        </box>
        <box h={1} w={28} fill={t.c.border} />
        <box id={`${id}-zoom-out`} w={28} h={28} center cursor="pointer" hoverFill={mapColors.ctrlHover} role="button" label="Zoom out" onPress={() => zoomBy(-1)}>
          <Icon icon={Icons.stella.Minus} size={14} color={t.c.foreground} />
        </box>
      </col>
      {withTiles ? <col absolute={{ right: 0, bottom: 0 }} raise={3} px={5} py={1} corners={[4, 0, 0, 0]} fill={mapColors.attrFill} inert>
        <text size={fontSize["2xs"]} lineHeight={12} color={t.c.textWeak} nowrap>
          {MAP_ATTRIBUTION}
        </text>
      </col> : null}
      {/* The hairline over the tiles (a border under them would be covered). */}
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} raise={3} radius={r} border={t.c.border} borderWidth={1} inert />
    </>
  ) : null;

  return (
    <col
      id={id}
      w={width}
      h={height}
      radius={r}
      clip={r}
      fill={mapPaper(basemap)}
      role="img"
      label={mapLabel}
      onSize={(s: { w: number; h: number }) => {
        setW(s.w);
        setH(s.h);
      }}
    >
      {body}
    </col>
  );
}
