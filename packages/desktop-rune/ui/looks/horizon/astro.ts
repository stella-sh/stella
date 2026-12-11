import { ZONES } from "./data";

/**
 * Where the sun and the moon are, from the clock alone: low-precision series (the sun within a
 * hundredth of a degree, the moon within about a third), which is finer than a window can show.
 * Angles are radians unless a name says degrees; azimuth runs from north through east.
 */
const RAD = Math.PI / 180;
const TAU = Math.PI * 2;
const DAY = 86_400_000;
/** Degrees the sky turns in a day (a sidereal day is a little shorter than a solar one). */
const TURN = 360.98564736629;

const wrap = (x: number) => ((x % TAU) + TAU) % TAU;
/** An angle folded into -π..π. */
export const fold = (x: number) => wrap(x + Math.PI) - Math.PI;

export type Place = { lat: number; lon: number };

/** Where the user probably is: their time zone's reference city, or failing that the meridian of their standard time at a temperate latitude. */
export function placeOf(zone: string | undefined, date = new Date()): Place {
  const [region, ...rest] = (zone ?? "").split("/");
  const block = ZONES.split(";").find((b) => b.startsWith(`${region}/`));
  const city = rest.join("/").replace(/[^\w/+-]/g, "");
  const found = block && city ? new RegExp(`(?:/|\\d)${city}(\\d\\d)(\\d{3})`).exec(block) : null;
  if (found) {
    const lon = Number(found[2]);
    return { lat: (Number(found[1]) * 2 - 90) * RAD, lon: (lon > 180 ? lon - 360 : lon) * RAD };
  }
  const year = date.getFullYear();
  const standard = Math.max(new Date(year, 0, 1).getTimezoneOffset(), new Date(year, 6, 1).getTimezoneOffset());
  return { lat: (region === "Australia" ? -33 : 40) * RAD, lon: (-standard / 4) * RAD };
}

/** Days since the J2000 epoch. */
const days = (ms: number) => ms / DAY - 10957.5;

/** Local sidereal time: the right ascension now crossing the meridian. */
const sidereal = (n: number, lon: number) => wrap((280.46061837 + TURN * n) * RAD + lon);

const OBLIQUITY = 23.4393 * RAD;

function equatorial(lambda: number, beta: number) {
  const ra = Math.atan2(Math.sin(lambda) * Math.cos(OBLIQUITY) - Math.tan(beta) * Math.sin(OBLIQUITY), Math.cos(lambda));
  const dec = Math.asin(Math.sin(beta) * Math.cos(OBLIQUITY) + Math.cos(beta) * Math.sin(OBLIQUITY) * Math.sin(lambda));
  return { ra, dec };
}

export type Body = {
  /** Altitude above the horizon and azimuth. */
  alt: number;
  az: number;
  /** Hour angle (negative before it crosses the meridian) and declination. */
  hour: number;
  dec: number;
};

function horizontal(ra: number, dec: number, lst: number, lat: number): Body {
  const hour = fold(lst - ra);
  const alt = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hour));
  const az = wrap(Math.atan2(-Math.cos(dec) * Math.sin(hour), Math.sin(dec) * Math.cos(lat) - Math.cos(dec) * Math.cos(hour) * Math.sin(lat)));
  return { alt, az, hour, dec };
}

function sunEcliptic(n: number) {
  const g = (357.528 + 0.9856003 * n) * RAD;
  return (280.46 + 0.9856474 * n) * RAD + (1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
}

export function sunAt(ms: number, place: Place): Body {
  const n = days(ms);
  const { ra, dec } = equatorial(sunEcliptic(n), 0);
  return horizontal(ra, dec, sidereal(n, place.lon), place.lat);
}

export type Moon = Body & {
  /** Lit fraction of the disc, 0 (new) to 1 (full). */
  lit: number;
  /** How far round its month it is, 0..1: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter. */
  age: number;
};

export function moonAt(ms: number, place: Place): Moon {
  const n = days(ms);
  const m = (134.963 + 13.064993 * n) * RAD;
  const f = (93.272 + 13.22935 * n) * RAD;
  const d = (297.85 + 12.190749 * n) * RAD;
  const ms0 = (357.528 + 0.9856003 * n) * RAD;
  const lambda = (218.316 + 13.176396 * n + 6.289 * Math.sin(m) - 1.274 * Math.sin(m - 2 * d) + 0.658 * Math.sin(2 * d) + 0.214 * Math.sin(2 * m) - 0.186 * Math.sin(ms0) - 0.114 * Math.sin(2 * f)) * RAD;
  const beta = (5.128 * Math.sin(f) + 0.281 * Math.sin(m + f) + 0.278 * Math.sin(m - f) + 0.173 * Math.sin(2 * d - f)) * RAD;
  const { ra, dec } = equatorial(lambda, beta);
  const body = horizontal(ra, dec, sidereal(n, place.lon), place.lat);
  // The moon is close enough that standing on the Earth's surface lowers it by up to a degree.
  body.alt -= 0.9507 * RAD * Math.cos(body.alt);
  const apart = lambda - sunEcliptic(n);
  return { ...body, lit: (1 - Math.cos(beta) * Math.cos(apart)) / 2, age: wrap(apart) / TAU };
}

/** A star's place in the sky from its right ascension and declination. */
export function starAt(ra: number, dec: number, lst: number, lat: number) {
  return horizontal(ra, dec, lst, lat);
}

export const siderealAt = (ms: number, place: Place) => sidereal(days(ms), place.lon);

/** The sun's centre at the moment its upper edge touches a flat horizon, refraction included. */
const RISE = -0.833 * RAD;

export type SunDay = {
  /** When the sun is highest today. */
  noon: number;
  /** Sunrise and sunset, or null where the sun stays up or down all day. */
  rise: number | null;
  set: number | null;
};

/** Today's solar noon, sunrise and sunset, for the local day `ms` falls in. */
export function sunDay(ms: number, place: Place): SunDay {
  const midday = new Date(ms);
  midday.setHours(12, 0, 0, 0);
  let noon = midday.getTime();
  for (let i = 0; i < 2; i++) noon -= (sunAt(noon, place).hour / RAD / TURN) * DAY;
  const { dec } = sunAt(noon, place);
  const cos = (Math.sin(RISE) - Math.sin(place.lat) * Math.sin(dec)) / (Math.cos(place.lat) * Math.cos(dec));
  if (cos <= -1 || cos >= 1) return { noon, rise: null, set: null };
  const half = (Math.acos(cos) / RAD / TURN) * DAY;
  const settle = (at: number) => {
    let t = at;
    for (let i = 0; i < 2; i++) {
      const a = sunAt(t, place).alt;
      const rate = (sunAt(t + 60_000, place).alt - a) / 60_000;
      if (Math.abs(rate) < 1e-12) break;
      t += (RISE - a) / rate;
    }
    return t;
  };
  return { noon, rise: settle(noon - half), set: settle(noon + half) };
}
