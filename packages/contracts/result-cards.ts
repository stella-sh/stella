// A reply's ```results block: shopping and travel results the chat draws as a card (products, flights, hotels, or a
// booking confirmation). The body is JSON; this reads it tolerantly (bounded sizes, bad rows dropped) and never throws.

export const RESULTS_FENCE = "results";

export type ResultRating = { value: number; count?: number };

export type ProductResult = {
  name: string;
  price?: string;
  oldPrice?: string;
  store?: string;
  url?: string;
  image?: string;
  rating?: ResultRating;
  badge?: string;
  message?: string;
};

export type FlightResult = {
  airline: string;
  flightNo?: string;
  depart: string;
  arrive: string;
  duration?: string;
  stops?: number | string;
  price?: string;
  tag?: string;
  url?: string;
  message?: string;
};

export type HotelResult = {
  name: string;
  price?: string;
  total?: string;
  rating?: ResultRating;
  area?: string;
  summary?: string;
  image?: string;
  url?: string;
  message?: string;
};

export type BookingType = "flight" | "hotel" | "order" | "event";

export type ResultDetail = { label: string; value: string };

export type ProductsCard = { kind: "products"; title?: string; items: ProductResult[] };
export type FlightsCard = { kind: "flights"; from: string; to: string; date?: string; travellers?: string; cabin?: string; options: FlightResult[] };
export type HotelsCard = { kind: "hotels"; place: string; checkIn?: string; checkOut?: string; nights?: number; items: HotelResult[] };
export type BookingCard = {
  kind: "booking";
  type: BookingType;
  title: string;
  code?: string;
  provider?: string;
  flightNo?: string;
  date?: string;
  from?: string;
  to?: string;
  fromName?: string;
  toName?: string;
  depart?: string;
  arrive?: string;
  duration?: string;
  terminal?: string;
  gate?: string;
  boards?: string;
  group?: string;
  seat?: string;
  passenger?: string;
  checkIn?: string;
  checkOut?: string;
  address?: string;
  total?: string;
  image?: string;
  qrText?: string;
  url?: string;
  details: ResultDetail[];
};

export type ResultCard = ProductsCard | FlightsCard | HotelsCard | BookingCard;

export const RESULT_LIMITS = { products: 12, flights: 8, hotels: 10, details: 10, source: 24_000 } as const;

const SHORT = 60;
const NAME = 140;
const LONG = 220;
const URL_MAX = 2048;
const QR_MAX = 1200;

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

const str = (value: unknown, max = SHORT): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text ? clip(text, max) : undefined;
};

const pick = (obj: Obj, keys: readonly string[], max = SHORT): string | undefined => {
  for (const key of keys) {
    const value = str(obj[key], max);
    if (value !== undefined) return value;
  }
  return undefined;
};

const webUrl = (value: unknown, httpsOnly = false): string | undefined => {
  if (typeof value !== "string" || value.length > URL_MAX) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol === "https:" || (!httpsOnly && url.protocol === "http:")) return url.href;
  } catch {
    return undefined;
  }
  return undefined;
};

const formatMoney = (amount: number, currency: string | undefined): string => {
  const whole = Number.isInteger(amount);
  if (currency && /^[A-Za-z]{3}$/u.test(currency)) {
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }).format(amount);
    } catch {
      // An unknown code falls through to the plain amount with the code.
    }
  }
  const plain = amount.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  return currency ? `${plain} ${clip(currency, 8)}` : plain;
};

const money = (value: unknown, currency: string | undefined): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return formatMoney(value, currency);
  if (isObj(value)) return money(value.amount ?? value.value, str(value.currency, 8) ?? currency);
  return str(value, 32);
};

const rating = (value: unknown, count: unknown): ResultRating | undefined => {
  const raw = isObj(value) ? (value.value ?? value.score ?? value.stars) : value;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 10) return undefined;
  const c = isObj(value) ? (value.count ?? value.reviews) : count;
  const reviews = typeof c === "number" ? c : typeof c === "string" ? Number.parseInt(c.replace(/[^\d]/gu, ""), 10) : Number.NaN;
  return Number.isFinite(reviews) && reviews > 0 ? { value: Math.round(n * 10) / 10, count: Math.round(reviews) } : { value: Math.round(n * 10) / 10 };
};

const stopsOf = (value: unknown): number | string | undefined => {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 10) return value;
  if (Array.isArray(value)) return value.length;
  return str(value, 40);
};

const rows = <T>(value: unknown, max: number, read: (row: Obj) => T | null): T[] => {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const row of value) {
    if (out.length >= max) break;
    if (!isObj(row)) continue;
    const item = read(row);
    if (item) out.push(item);
  }
  return out;
};

const drop = <T extends Obj>(value: T): T => {
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  return value;
};

const readProduct = (currency: string | undefined) => (row: Obj): ProductResult | null => {
  const name = pick(row, ["name", "title"], NAME);
  if (!name) return null;
  const cur = str(row.currency, 8) ?? currency;
  return drop({
    name,
    price: money(row.price, cur),
    oldPrice: money(row.oldPrice ?? row.was ?? row.listPrice, cur),
    store: pick(row, ["store", "site", "seller", "merchant", "brand"]),
    url: webUrl(row.url ?? row.link),
    image: webUrl(row.image ?? row.imageUrl ?? row.photo, true),
    rating: rating(row.rating, row.reviews ?? row.ratingCount),
    badge: pick(row, ["badge", "tag", "label"], 32),
    message: pick(row, ["message", "ask"], LONG),
  });
};

const readFlight = (currency: string | undefined) => (row: Obj): FlightResult | null => {
  const depart = pick(row, ["depart", "departs", "departure", "departTime"], 24);
  const arrive = pick(row, ["arrive", "arrives", "arrival", "arriveTime"], 24);
  const airline = pick(row, ["airline", "carrier", "operator"], SHORT);
  if (!depart || !arrive || !airline) return null;
  return drop({
    airline,
    flightNo: pick(row, ["flightNo", "flight", "flightNumber", "number"], 24),
    depart,
    arrive,
    duration: pick(row, ["duration"], 24),
    stops: stopsOf(row.stops),
    price: money(row.price, str(row.currency, 8) ?? currency),
    tag: pick(row, ["tag", "badge", "label"], 24),
    url: webUrl(row.url ?? row.link),
    message: pick(row, ["message", "ask"], LONG),
  });
};

const readHotel = (currency: string | undefined) => (row: Obj): HotelResult | null => {
  const name = pick(row, ["name", "title"], NAME);
  if (!name) return null;
  const cur = str(row.currency, 8) ?? currency;
  return drop({
    name,
    price: money(row.price ?? row.pricePerNight ?? row.nightly, cur),
    total: money(row.total ?? row.totalPrice, cur),
    rating: rating(row.rating, row.reviews ?? row.ratingCount),
    area: pick(row, ["area", "neighborhood", "location"], SHORT),
    summary: pick(row, ["summary", "description", "note"], LONG),
    image: webUrl(row.image ?? row.imageUrl ?? row.photo, true),
    url: webUrl(row.url ?? row.link),
    message: pick(row, ["message", "ask"], LONG),
  });
};

const BOOKING_TYPES: readonly BookingType[] = ["flight", "hotel", "order", "event"];

const readBooking = (obj: Obj): BookingCard | null => {
  const rawType = str(obj.type, 16)?.toLowerCase();
  const from = pick(obj, ["from", "origin"], 40);
  const to = pick(obj, ["to", "destination"], 40);
  const type: BookingType = BOOKING_TYPES.includes(rawType as BookingType) ? (rawType as BookingType) : obj.seat || obj.gate || obj.flightNo ? "flight" : obj.checkIn ? "hotel" : "order";
  const code = pick(obj, ["code", "confirmation", "confirmationCode", "reference", "pnr", "orderNumber"], 40);
  const title = pick(obj, ["title", "name", "provider", "airline"], NAME) ?? (from && to ? `${from} → ${to}` : undefined);
  if (!title && !code) return null;
  const currency = str(obj.currency, 8);
  const details = rows(obj.details ?? obj.fields, RESULT_LIMITS.details, (row) => {
    const label = pick(row, ["label", "name", "key"], 32);
    const value = pick(row, ["value", "text"], LONG);
    return label && value ? { label, value } : null;
  });
  return drop({
    kind: "booking" as const,
    type,
    title: title ?? code!,
    code,
    provider: pick(obj, ["provider", "airline", "carrier", "merchant", "venue"], SHORT),
    flightNo: pick(obj, ["flightNo", "flight", "flightNumber"], 24),
    date: pick(obj, ["date", "when"], 40),
    from,
    to,
    fromName: pick(obj, ["fromName", "fromCity"], 40),
    toName: pick(obj, ["toName", "toCity"], 40),
    depart: pick(obj, ["depart", "departs", "departure"], 24),
    arrive: pick(obj, ["arrive", "arrives", "arrival"], 24),
    duration: pick(obj, ["duration"], 24),
    terminal: pick(obj, ["terminal"], 12),
    gate: pick(obj, ["gate"], 12),
    boards: pick(obj, ["boards", "boarding", "boardingTime"], 24),
    group: pick(obj, ["group", "zone", "boardingGroup"], 12),
    seat: pick(obj, ["seat"], 12),
    passenger: pick(obj, ["passenger", "guest", "name_on_booking", "attendee"], SHORT),
    checkIn: pick(obj, ["checkIn", "checkin"], 40),
    checkOut: pick(obj, ["checkOut", "checkout"], 40),
    address: pick(obj, ["address"], LONG),
    total: money(obj.total ?? obj.price, currency),
    image: webUrl(obj.image ?? obj.imageUrl ?? obj.photo, true),
    qrText: typeof obj.qrText === "string" && obj.qrText.trim() ? obj.qrText.trim().slice(0, QR_MAX) : typeof obj.qr === "string" && obj.qr.trim() ? obj.qr.trim().slice(0, QR_MAX) : undefined,
    url: webUrl(obj.url ?? obj.link),
    details,
  });
};

const inferKind = (obj: Obj): ResultCard["kind"] | null => {
  const kind = str(obj.kind, 16)?.toLowerCase();
  if (kind === "products" || kind === "flights" || kind === "hotels" || kind === "booking") return kind;
  if (kind === "product" || kind === "shopping") return "products";
  if (kind === "flight") return "flights";
  if (kind === "hotel" || kind === "stays") return "hotels";
  if (kind === "confirmation" || kind === "boarding-pass" || kind === "ticket" || kind === "order") return "booking";
  if (Array.isArray(obj.options) || Array.isArray(obj.flights)) return "flights";
  if (Array.isArray(obj.items) && (obj.place || obj.checkIn || obj.location)) return "hotels";
  if (Array.isArray(obj.items) || Array.isArray(obj.products)) return "products";
  if (obj.code || obj.confirmation || obj.qrText) return "booking";
  return null;
};

const parseJson = (source: string): { value: unknown } | { error: string } => {
  try {
    return { value: JSON.parse(source) };
  } catch (first) {
    const repaired = source
      .replace(/[\u201c\u201d]/gu, '"')
      .replace(/[\u2018\u2019]/gu, "'")
      .replace(/,\s*([}\]])/gu, "$1");
    try {
      return { value: JSON.parse(repaired) };
    } catch {
      return { error: first instanceof Error ? first.message : "not JSON" };
    }
  }
};

/** Reads a ```results body into a card, or says why it can't draw. */
export function readResultCard(source: string): { card: ResultCard } | { problem: string } {
  const body = source.trim();
  if (!body) return { problem: "The block is empty." };
  if (body.length > RESULT_LIMITS.source) return { problem: `The block is over ${RESULT_LIMITS.source} characters.` };
  const parsed = parseJson(body);
  if ("error" in parsed) return { problem: `The body isn't valid JSON (${parsed.error}).` };
  const obj = parsed.value;
  if (!isObj(obj)) return { problem: "The body must be one JSON object." };
  const kind = inferKind(obj);
  if (!kind) return { problem: 'It has no "kind" ("products", "flights", "hotels" or "booking").' };
  const currency = str(obj.currency, 8);
  if (kind === "products") {
    const items = rows(obj.items ?? obj.products, RESULT_LIMITS.products, readProduct(currency));
    return items.length > 0 ? { card: drop({ kind, title: pick(obj, ["title"], NAME), items }) } : { problem: 'No product in "items" has a "name".' };
  }
  if (kind === "flights") {
    const route = isObj(obj.route) ? obj.route : obj;
    const from = pick(route, ["from", "origin"], 40);
    const to = pick(route, ["to", "destination"], 40);
    const options = rows(obj.options ?? obj.flights, RESULT_LIMITS.flights, readFlight(currency));
    if (!from || !to) return { problem: 'Flights need "from" and "to".' };
    if (options.length === 0) return { problem: 'No flight in "options" has "airline", "depart" and "arrive".' };
    return { card: drop({ kind, from, to, date: pick(obj, ["date", "when"], 40), travellers: pick(obj, ["travellers", "travelers", "passengers"], 40), cabin: pick(obj, ["cabin", "class"], 32), options }) };
  }
  if (kind === "hotels") {
    const items = rows(obj.items ?? obj.hotels, RESULT_LIMITS.hotels, readHotel(currency));
    const place = pick(obj, ["place", "location", "city", "title"], SHORT);
    if (!place) return { problem: 'Hotels need a "place".' };
    if (items.length === 0) return { problem: 'No hotel in "items" has a "name".' };
    const nights = typeof obj.nights === "number" && Number.isInteger(obj.nights) && obj.nights > 0 && obj.nights < 400 ? obj.nights : undefined;
    return { card: drop({ kind, place, checkIn: pick(obj, ["checkIn", "checkin"], 40), checkOut: pick(obj, ["checkOut", "checkout"], 40), nights, items }) };
  }
  const booking = readBooking(obj);
  return booking ? { card: booking } : { problem: 'A booking needs a "title" or a confirmation "code".' };
}

export const parseResultCard = (source: string): ResultCard | null => {
  const read = readResultCard(source);
  return "card" in read ? read.card : null;
};

const stopsText = (stops: number | string | undefined): string | undefined =>
  stops === undefined ? undefined : typeof stops === "string" ? stops : stops === 0 ? "nonstop" : `${stops} stop${stops === 1 ? "" : "s"}`;

const join = (parts: ReadonlyArray<string | undefined>, sep = " "): string => parts.filter((part): part is string => Boolean(part)).join(sep);

const TEXT_ROWS = 4;

const listed = <T>(items: readonly T[], line: (item: T) => string): string => {
  const shown = items.slice(0, TEXT_ROWS).map(line).join("; ");
  return items.length > TEXT_ROWS ? `${shown}; +${items.length - TEXT_ROWS} more` : shown;
};

/** A short line for where the card can't draw: notifications, voice, Slack, copy, older apps. */
export function resultCardText(card: ResultCard): string {
  switch (card.kind) {
    case "products":
      return `${card.title ?? "Products"}: ${listed(card.items, (item) => join([item.name, item.price, item.store ? `(${item.store})` : undefined]))}`;
    case "flights":
      return `Flights ${card.from} → ${card.to}${card.date ? `, ${card.date}` : ""}: ${listed(card.options, (option) => join([option.airline, `${option.depart}–${option.arrive}`, stopsText(option.stops), option.price]))}`;
    case "hotels":
      return `Hotels in ${card.place}${card.checkIn ? `, ${join([card.checkIn, card.checkOut], "–")}` : ""}: ${listed(card.items, (item) => join([item.name, item.price ? `${item.price}/night` : undefined]))}`;
    case "booking": {
      const label = card.type === "flight" ? (card.qrText ? "Boarding pass" : "Flight booked") : card.type === "hotel" ? "Hotel booked" : card.type === "event" ? "Tickets" : "Order";
      const route = card.from && card.to ? `${card.from} → ${card.to}` : undefined;
      return `${label}: ${join(
        [
          join([card.title, card.flightNo]),
          route && route !== card.title ? route : undefined,
          join([card.date, card.depart]),
          card.checkIn ? join([card.checkIn, card.checkOut], "–") : undefined,
          card.seat ? `seat ${card.seat}` : undefined,
          card.total,
          card.code ? `confirmation ${card.code}` : undefined,
        ],
        ", ",
      )}`;
    }
  }
}