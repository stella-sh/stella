export type LatLng = { lat: number; lng: number };
export type MapCamera = { center: LatLng; zoom: number };
export type MapMarkerShape = { lat: number; lng: number; label?: string; detail?: string; color?: string; icon?: string; index: number };
export type MapBasemap = "light" | "dark" | "streets";
export type MapTile = { key: string; url: string; labels?: string; left: number; top: number; size: number };

export const TILE = 256;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 18;
export const SINGLE_ZOOM = 14;
export const MAP_ATTRIBUTION = "Powered by Esri · © OpenStreetMap";

const MAX_LAT = 85.05112878;
const clampLat = (lat: number) => Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
export const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const num = (v: unknown): number | undefined => (finite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

export function project(p: LatLng, z: number): { x: number; y: number } {
  const scale = TILE * 2 ** z;
  const lat = (clampLat(p.lat) * Math.PI) / 180;
  return { x: ((p.lng + 180) / 360) * scale, y: ((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * scale };
}

export function unproject(x: number, y: number, z: number): LatLng {
  const scale = TILE * 2 ** z;
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng: ((((lng + 180) % 360) + 360) % 360) - 180 };
}

export function latLngOf(value: unknown): LatLng | null {
  if (Array.isArray(value)) {
    const lat = num(value[0]);
    const lng = num(value[1]);
    return lat !== undefined && lng !== undefined && Math.abs(lat) <= 90 ? { lat, lng } : null;
  }
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const lat = num(o.lat ?? o.latitude);
  const lng = num(o.lng ?? o.lon ?? o.long ?? o.longitude);
  if (lat !== undefined && lng !== undefined) return Math.abs(lat) <= 90 ? { lat, lng } : null;
  const inner = o.position ?? o.coords ?? o.coordinates ?? o.location ?? o.center;
  return inner !== undefined && inner !== value ? latLngOf(inner) : null;
}

export function mapMarkers(value: unknown): MapMarkerShape[] {
  if (!Array.isArray(value)) return [];
  const out: MapMarkerShape[] = [];
  value.forEach((m, index) => {
    const at = latLngOf(m);
    if (!at) return;
    const o = (m && typeof m === "object" && !Array.isArray(m) ? m : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : typeof v === "number" ? String(v) : undefined);
    const label = text(o.label ?? o.title ?? o.name);
    const detail = text(o.detail ?? o.subtitle ?? o.description);
    out.push({ ...at, index, ...(label ? { label } : {}), ...(detail ? { detail } : {}), ...(typeof o.color === "string" ? { color: o.color } : {}), ...(typeof o.icon === "string" ? { icon: o.icon } : {}) });
  });
  return out;
}

/** Google's encoded polyline format (what route APIs return), precision 5. */
export function decodePolyline(encoded: string): LatLng[] {
  const out: LatLng[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let shift = 0;
    let result = 0;
    let b: number;
    do {
      if (i >= encoded.length) return null;
      b = encoded.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < encoded.length) {
    const dlat = next();
    const dlng = next();
    if (dlat === null || dlng === null) break;
    lat += dlat;
    lng += dlng;
    out.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return out;
}

export function mapRoute(value: unknown): LatLng[] {
  if (typeof value === "string") return value.trim() ? decodePolyline(value.trim()) : [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    return mapRoute(o.points ?? o.path ?? o.coordinates ?? o.polyline ?? []);
  }
  if (!Array.isArray(value)) return [];
  const pairs = value.every((p) => Array.isArray(p));
  if (pairs && value.length > 0 && value.some((p) => Math.abs(Number((p as unknown[])[0])) > 90)) {
    return value.map((p) => latLngOf([(p as unknown[])[1], (p as unknown[])[0]])).filter((p): p is LatLng => p !== null);
  }
  return value.map(latLngOf).filter((p): p is LatLng => p !== null);
}

export type MapInsets = { top: number; right: number; bottom: number; left: number };

export function fitCamera(points: readonly LatLng[], w: number, h: number, insets: number | MapInsets = 40): MapCamera {
  const pad = typeof insets === "number" ? { top: insets, right: insets, bottom: insets, left: insets } : insets;
  if (points.length === 0) return { center: { lat: 20, lng: 0 }, zoom: MIN_ZOOM };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    const { x, y } = project(p, 0);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const roomW = Math.max(40, w - pad.left - pad.right);
  const roomH = Math.max(40, h - pad.top - pad.bottom);
  const zoom = points.length === 1 ? SINGLE_ZOOM : clampZoom(Math.min(SINGLE_ZOOM + 2, Math.log2(Math.min(roomW / Math.max(1e-9, maxX - minX), roomH / Math.max(1e-9, maxY - minY)))));
  const scale = 2 ** zoom;
  const cx = (minX + maxX) / 2 + (pad.right - pad.left) / 2 / scale;
  const cy = (minY + maxY) / 2 + (pad.bottom - pad.top) / 2 / scale;
  return { center: unproject(cx, cy, 0), zoom };
}

export const LABELS_UP_TO = 8;

export function mapBasemap(value: unknown, dark: boolean): MapBasemap {
  if (value === "light" || value === "dark" || value === "streets") return value;
  return dark ? "dark" : "light";
}

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
const STYLE: Record<MapBasemap, { base: string; labels?: string; maxZoom: number }> = {
  light: { base: "Canvas/World_Light_Gray_Base", labels: "Canvas/World_Light_Gray_Reference", maxZoom: 16 },
  dark: { base: "Canvas/World_Dark_Gray_Base", labels: "Canvas/World_Dark_Gray_Reference", maxZoom: 16 },
  streets: { base: "World_Street_Map", maxZoom: 18 },
};
const esriTile = (service: string, z: number, x: number, y: number) => `${ESRI}/${service}/MapServer/tile/${z}/${y}/${x}`;

export function tileUrl(z: number, x: number, y: number, basemap: MapBasemap): string {
  return esriTile(STYLE[basemap].base, z, x, y);
}

export const tileMaxZoom = (basemap: MapBasemap) => STYLE[basemap].maxZoom;

export const mapPaper = (basemap: MapBasemap) => (basemap === "dark" ? "#363636" : basemap === "streets" ? "#f3efe6" : "#e8e8e8");

export function mapTiles(camera: MapCamera, w: number, h: number, basemap: MapBasemap, tileZoom?: number, withLabels = true): MapTile[] {
  const style = STYLE[basemap];
  const tz = Math.max(0, Math.min(style.maxZoom, tileZoom ?? Math.round(camera.zoom)));
  const s = 2 ** (camera.zoom - tz);
  const size = TILE * s;
  const c = project(camera.center, tz);
  const left0 = w / 2 - c.x * s;
  const top0 = h / 2 - c.y * s;
  const n = 2 ** tz;
  const x0 = Math.floor(-left0 / size);
  const x1 = Math.floor((w - left0) / size);
  const y0 = Math.max(0, Math.floor(-top0 / size));
  const y1 = Math.min(n - 1, Math.floor((h - top0) / size));
  const out: MapTile[] = [];
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const wx = ((tx % n) + n) % n;
      const labels = withLabels && style.labels ? esriTile(style.labels, tz, wx, ty) : undefined;
      out.push({ key: `${tz}/${tx}/${ty}`, url: esriTile(style.base, tz, wx, ty), ...(labels ? { labels } : {}), left: left0 + tx * size, top: top0 + ty * size, size });
    }
  }
  return out;
}

export function mapPoint(camera: MapCamera, w: number, h: number, p: LatLng): { x: number; y: number } {
  const c = project(camera.center, camera.zoom);
  const q = project(p, camera.zoom);
  const world = TILE * 2 ** camera.zoom;
  let dx = q.x - c.x;
  if (dx > world / 2) dx -= world;
  else if (dx < -world / 2) dx += world;
  return { x: w / 2 + dx, y: h / 2 + (q.y - c.y) };
}

export function mapLatLngAt(camera: MapCamera, w: number, h: number, x: number, y: number): LatLng {
  const c = project(camera.center, camera.zoom);
  return unproject(c.x + (x - w / 2), clampWorldY(c.y + (y - h / 2), camera.zoom), camera.zoom);
}

const clampWorldY = (y: number, z: number) => Math.max(0, Math.min(TILE * 2 ** z, y));

export function panCamera(camera: MapCamera, h: number, dx: number, dy: number): MapCamera {
  const c = project(camera.center, camera.zoom);
  const world = TILE * 2 ** camera.zoom;
  const y = Math.max(Math.min(h / 2, world / 2), Math.min(world - Math.min(h / 2, world / 2), c.y - dy));
  return { center: unproject(c.x - dx, y, camera.zoom), zoom: camera.zoom };
}

export function zoomCameraAt(camera: MapCamera, w: number, h: number, zoom: number, x: number, y: number): MapCamera {
  const z = clampZoom(zoom);
  const anchor = mapLatLngAt(camera, w, h, x, y);
  const a = project(anchor, z);
  return { center: unproject(a.x - (x - w / 2), clampWorldY(a.y - (y - h / 2), z), z), zoom: z };
}

export function routePath(camera: MapCamera, w: number, h: number, route: readonly LatLng[]): string {
  const len = route.length;
  if (len < 2) return "";
  const margin = Math.max(w, h);
  const scale = TILE * 2 ** camera.zoom;
  const halfWorld = scale * 0.5;
  const halfW = w * 0.5;
  const c = project(camera.center, camera.zoom);
  const cx = c.x;
  const oy = h * 0.5 - c.y;
  const minX = -margin;
  const maxX = w + margin;
  const minY = -margin;
  const maxY = h + margin;
  const deg2rad = Math.PI / 180;
  const inv2Pi = 0.5 / Math.PI;
  const inv360Scale = scale / 360;
  let d = "";
  let pen = false;
  let hasPrev = false;
  let prevX = 0;
  let prevY = 0;
  let prevIn = false;
  for (let i = 0; i < len; i++) {
    const p = route[i]!;
    const lat = Math.max(-MAX_LAT, Math.min(MAX_LAT, p.lat)) * deg2rad;
    let dx = (p.lng + 180) * inv360Scale - cx;
    if (dx > halfWorld) dx -= scale;
    else if (dx < -halfWorld) dx += scale;
    const px = halfW + dx;
    const py = oy + (0.5 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) * inv2Pi) * scale;
    const curIn = px > minX && px < maxX && py > minY && py < maxY;
    if (curIn || (hasPrev && prevIn)) {
      if (!pen && hasPrev) d += `M${r1(prevX)} ${r1(prevY)}`;
      d += `${pen || hasPrev ? "L" : "M"}${r1(px)} ${r1(py)}`;
      pen = true;
    } else pen = false;
    prevX = px;
    prevY = py;
    prevIn = curIn;
    hasPrev = true;
  }
  return d;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export function initialCamera(props: Record<string, unknown>, w: number, h: number): MapCamera {
  const markers = mapMarkers(props.markers);
  const route = mapRoute(props.route);
  const center = latLngOf(props.center);
  const zoom = num(props.zoom);
  const you = latLngOf(props.userLocation);
  const points: LatLng[] = [...markers, ...route];
  if (points.length === 0 && you) points.push(you);
  const longest = markers.length <= LABELS_UP_TO ? markers.reduce((n, m) => Math.max(n, m.label ? m.label.length : 0), 0) : 0;
  const right = Math.min(w * 0.4, Math.max(48, longest ? longest * 6.6 + 40 : 0));
  const fit = fitCamera(points, w, h, { top: 56, right, bottom: 32, left: 32 });
  return { center: center ?? fit.center, zoom: zoom !== undefined ? clampZoom(zoom) : center ? SINGLE_ZOOM : fit.zoom };
}

function pushCameraPoint(parts: string[], value: unknown): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as { lat?: unknown; lng?: unknown };
    if (typeof o.lat === "number" && typeof o.lng === "number" && Number.isFinite(o.lat) && Number.isFinite(o.lng) && Math.abs(o.lat) <= 90) {
      parts.push(`${Math.round(o.lat * 1e5)},${Math.round(o.lng * 1e5)}`);
      return;
    }
  }
  const p = latLngOf(value);
  if (p) parts.push(`${Math.round(p.lat * 1e5)},${Math.round(p.lng * 1e5)}`);
}

export function cameraKey(props: Record<string, unknown>): string {
  const center = latLngOf(props.center);
  if (center) return `c${center.lat},${center.lng},${num(props.zoom) ?? ""}`;
  const parts: string[] = [];
  if (Array.isArray(props.markers)) {
    for (let i = 0; i < props.markers.length; i++) pushCameraPoint(parts, props.markers[i]);
  }
  const rawRoute = props.route;
  if (Array.isArray(rawRoute)) {
    let allArrays = rawRoute.length > 0;
    for (let i = 0; i < rawRoute.length; i++) {
      if (!Array.isArray(rawRoute[i])) {
        allArrays = false;
        break;
      }
    }
    if (allArrays) {
      const route = mapRoute(rawRoute);
      for (let i = 0; i < route.length; i++) {
        const p = route[i]!;
        parts.push(`${Math.round(p.lat * 1e5)},${Math.round(p.lng * 1e5)}`);
      }
    } else {
      for (let i = 0; i < rawRoute.length; i++) pushCameraPoint(parts, rawRoute[i]);
    }
  } else if (rawRoute !== undefined && rawRoute !== null) {
    const route = mapRoute(rawRoute);
    for (let i = 0; i < route.length; i++) {
      const p = route[i]!;
      parts.push(`${Math.round(p.lat * 1e5)},${Math.round(p.lng * 1e5)}`);
    }
  }
  if (parts.length === 0) {
    const you = latLngOf(props.userLocation);
    return you ? `u${Math.round(you.lat * 1e3)},${Math.round(you.lng * 1e3)}` : `z${num(props.zoom) ?? ""}`;
  }
  return `f${parts.length}:${parts.join(";")}:${num(props.zoom) ?? ""}`;
}
