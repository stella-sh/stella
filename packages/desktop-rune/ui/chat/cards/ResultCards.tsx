import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { qrSvgDataUrl } from "@stella/contracts/qr-code";
import type { BookingCard, FlightResult, FlightsCard, HotelResult, HotelsCard, ProductResult, ProductsCard, ResultCard, ResultRating } from "@stella/contracts/result-cards";
import { useI18n } from "@/shared/i18n";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { Button, Icon, Icons, type IconData } from "../../kit";
import { derive, fixed, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { useChatSurfaceLook } from "../chat-text";
import { openChatWebLink } from "../Markdown";

/** Below this card width products turn from a row of tiles into a list, and rows tighten. */
const NARROW_W = 460;
const PRODUCT_TILE_W = 168;
const HOTEL_TILE_W = 232;
const QR_SIZE = 128;
const TNUM = "'tnum' 1";

const PLANE: IconData = {
  name: "result-cards/plane",
  view: 24,
  body: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z" fill="currentColor"/>',
};

const TITLE = look(fontSize.md, 600);
const BODY = look(fontSize.base, 400);
const META = { ...look(fontSize.sm, 400), lineHeight: 16 };

const cardLook = (t: Tokens) =>
  derive(t, "result-cards", (k) => ({
    tile: mixOklch(k.c.foreground, k.dark ? 8 : 5, "transparent"),
    rowHover: mixOklch(k.c.foreground, k.dark ? 6 : 4, "transparent"),
    rule: mixOklch(k.c.foreground, k.dark ? 12 : 9, "transparent"),
    ticket: mixOklch(k.c.foreground, k.dark ? 7 : 4, "transparent"),
  }));

const send = (text: string) => window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text } }));

const open = (url: string | undefined) => {
  if (url) openChatWebLink(url);
};

const dot = (parts: ReadonlyArray<string | undefined | false>) => parts.filter((part): part is string => Boolean(part)).join(" · ");

function useCardWidth(): [number, (size: { w: number }) => void] {
  const [w, setW] = useState(0);
  const onSize = useCallback(({ w: next }: { w: number }) => setW((prev) => (Math.abs(prev - next) < 1 ? prev : next)), []);
  return [w, onSize];
}

function useRatingText() {
  const { locale } = useI18n();
  return useCallback((rating: ResultRating | undefined) => (rating ? `★ ${rating.value}${rating.count ? ` (${rating.count.toLocaleString(locale)})` : ""}` : undefined), [locale]);
}

/** A sideways row that scrolls out to the bubble's edges rather than stopping at its padding. */
function Strip({ children }: { children: ReactNode }) {
  const bleed = useChatSurfaceLook().assistant.px;
  return (
    <row gap={12} scrollX mx={-bleed} px={bleed} pb={2}>
      {children}
    </row>
  );
}

function Header({ title, meta }: { title?: string; meta?: string }) {
  const t = useTokens();
  if (!title && !meta) return null;
  return (
    <col gap={1} minW={0}>
      {title ? (
        <text {...TITLE} color={t.c.textStrong} maxLines={2}>
          {title}
        </text>
      ) : null}
      {meta ? (
        <text {...META} color={t.c.textWeak} features={TNUM} maxLines={2}>
          {meta}
        </text>
      ) : null}
    </col>
  );
}

function Photo({ src, w, h, label, rounding = radius.xl }: { src?: string; w: number | "full"; h: number; label: string; rounding?: number }) {
  const t = useTokens();
  const l = cardLook(t);
  return (
    <box w={w} h={h} radius={rounding} clip={rounding} fill={l.tile} shrink={false} center>
      {src ? <image src={src} fit="cover" w="full" h="full" referrer="none" label={label} /> : <Icon icon={Icons.stella.Image} size={18} color={t.c.textWeaker} />}
    </box>
  );
}

/** A row or tile that opens its page; `inset` lets its hover fill reach a little past its content. */
function Pressable({ url, label, children, inset = 0, ...box }: { url?: string; label: string; children: ReactNode; inset?: number } & Record<string, unknown>) {
  const t = useTokens();
  const l = cardLook(t);
  return (
    <col
      role={url ? "link" : undefined}
      focusable={Boolean(url)}
      label={label}
      cursor={url ? "pointer" : undefined}
      hoverFill={url ? l.rowHover : undefined}
      motion={{ dur: 0.12, bounce: 0 }}
      onPress={url ? () => open(url) : undefined}
      {...(inset ? { mx: -inset, px: inset, my: -inset / 2, py: inset / 2 } : {})}
      {...box}
    >
      {children}
    </col>
  );
}

function Price({ price, oldPrice, size = fontSize.md }: { price?: string; oldPrice?: string; size?: number }) {
  const t = useTokens();
  if (!price && !oldPrice) return null;
  return (
    <row align="end" gap={6} minW={0}>
      {price ? (
        <text size={size} weight={600} color={t.c.textStrong} features={TNUM} nowrap>
          {price}
        </text>
      ) : null}
      {oldPrice ? (
        <text {...META} color={t.c.textWeak} features={TNUM} strike nowrap>
          {oldPrice}
        </text>
      ) : null}
    </row>
  );
}

function useProductMessage() {
  const { t } = useI18n();
  return (item: ProductResult) =>
    item.message ??
    (item.store && item.price
      ? t("app.chat.resultCards.send.buy", { name: item.name, store: item.store, price: item.price })
      : item.price
        ? t("app.chat.resultCards.send.buyFor", { name: item.name, price: item.price })
        : t("app.chat.resultCards.send.buyItem", { name: item.name }));
}

function ProductTile({ item, width, badgeLine }: { item: ProductResult; width: number; badgeLine: boolean }) {
  const t = useTokens();
  const { t: tr } = useI18n();
  const ratingText = useRatingText();
  const message = useProductMessage();
  return (
    <col w={width} shrink={false} gap={8}>
      <Pressable url={item.url} label={item.name} gap={8} radius={radius.xl}>
        <Photo src={item.image} w={width} h={width} label={item.name} />
        <col gap={2} minW={0} px={2}>
          {badgeLine ? (
            <box h={15} minW={0}>
              {item.badge ? (
                <text size={fontSize.xs} weight={500} lineHeight={15} color={t.c.textWeak} nowrap truncate>
                  {item.badge}
                </text>
              ) : null}
            </box>
          ) : null}
          <text {...BODY} weight={500} color={t.c.textStrong} maxLines={2} minH={Math.ceil(BODY.lineHeight * 2)}>
            {item.name}
          </text>
          <Price price={item.price} oldPrice={item.oldPrice} />
          <text {...META} color={t.c.textWeak} nowrap truncate>
            {dot([item.store, ratingText(item.rating)]) || " "}
          </text>
        </col>
      </Pressable>
      <box px={2}>
        <Button size="sm" onPress={() => send(message(item))}>
          {tr("app.chat.resultCards.buy")}
        </Button>
      </box>
    </col>
  );
}

function ProductRow({ item, first }: { item: ProductResult; first: boolean }) {
  const t = useTokens();
  const l = cardLook(t);
  const { t: tr } = useI18n();
  const ratingText = useRatingText();
  const message = useProductMessage();
  return (
    <row align="center" gap={10} pt={first ? 0 : 10} borderSides={first ? undefined : [1, 0, 0, 0]} border={first ? undefined : l.rule}>
      <Pressable url={item.url} label={item.name} grow={1} minW={0} radius={radius.lg} inset={6}>
        <row align="center" gap={10} minW={0}>
          <Photo src={item.image} w={56} h={56} label={item.name} rounding={radius.lg} />
          <col grow={1} minW={0} gap={1}>
            <text {...BODY} weight={500} color={t.c.textStrong} maxLines={2}>
              {item.name}
            </text>
            <Price price={item.price} oldPrice={item.oldPrice} size={fontSize.base} />
            <text {...META} color={t.c.textWeak} nowrap truncate>
              {dot([item.badge, item.store, ratingText(item.rating)])}
            </text>
          </col>
        </row>
      </Pressable>
      <Button size="sm" onPress={() => send(message(item))}>
        {tr("app.chat.resultCards.buy")}
      </Button>
    </row>
  );
}

function Products({ card, width }: { card: ProductsCard; width: number }) {
  const narrow = width > 0 && width < NARROW_W;
  return (
    <col gap={10} minW={0}>
      <Header title={card.title} />
      {narrow ? (
        <col gap={10}>
          {card.items.map((item, i) => (
            <ProductRow key={`${i}:${item.name}`} item={item} first={i === 0} />
          ))}
        </col>
      ) : (
        <Strip>
          {card.items.map((item, i) => (
            <ProductTile key={`${i}:${item.name}`} item={item} width={PRODUCT_TILE_W} badgeLine={card.items.some((other) => other.badge)} />
          ))}
        </Strip>
      )}
    </col>
  );
}

function useStopsText() {
  const { t, tPlural } = useI18n();
  return (stops: number | string | undefined) => (stops === undefined ? undefined : typeof stops === "string" ? stops : stops === 0 ? t("app.chat.resultCards.nonstop") : tPlural("app.chat.resultCards.stops", stops));
}

function FlightRow({ card, option, first, narrow }: { card: FlightsCard; option: FlightResult; first: boolean; narrow: boolean }) {
  const t = useTokens();
  const l = cardLook(t);
  const { t: tr } = useI18n();
  const stopsText = useStopsText();
  const flight = dot([option.airline, option.flightNo]);
  const message =
    option.message ??
    (option.price
      ? tr("app.chat.resultCards.send.flight", { flight, from: card.from, to: card.to, depart: option.depart, arrive: option.arrive, price: option.price })
      : tr("app.chat.resultCards.send.flightNoPrice", { flight, from: card.from, to: card.to, depart: option.depart, arrive: option.arrive }));
  const timeSize = narrow ? fontSize.lg : fontSize.xl;
  return (
    <row align="center" gap={12} pt={first ? 2 : 10} pb={2} borderSides={first ? undefined : [1, 0, 0, 0]} border={first ? undefined : l.rule}>
      <Pressable url={option.url} label={`${flight} ${option.depart} – ${option.arrive}`} grow={1} minW={0} radius={radius.lg} inset={8}>
        <row align="center" gap={12} minW={0}>
          <col grow={1} minW={0} gap={2}>
            <row align="center" gap={6} minW={0}>
              <text size={timeSize} weight={600} color={t.c.textStrong} features={TNUM} nowrap>
                {option.depart}
              </text>
              <Icon icon={Icons.stella.ArrowRight} size={13} color={t.c.textWeaker} />
              <text size={timeSize} weight={600} color={t.c.textStrong} features={TNUM} nowrap shrink minW={0} truncate>
                {option.arrive}
              </text>
            </row>
            <text {...META} color={t.c.textWeak} features={TNUM} maxLines={narrow ? 2 : 1} truncate={!narrow}>
              {dot([flight, option.duration, stopsText(option.stops)])}
            </text>
          </col>
          <col align="end" gap={2} shrink={false}>
            {option.price ? (
              <text size={fontSize.md} weight={600} color={t.c.textStrong} features={TNUM} nowrap>
                {option.price}
              </text>
            ) : null}
            {option.tag ? (
              <text {...META} color={t.c.textWeak} nowrap>
                {option.tag}
              </text>
            ) : null}
          </col>
        </row>
      </Pressable>
      <Button size="sm" onPress={() => send(message)}>
        {tr("app.chat.resultCards.select")}
      </Button>
    </row>
  );
}

function Flights({ card, width }: { card: FlightsCard; width: number }) {
  const narrow = width > 0 && width < NARROW_W;
  return (
    <col gap={8} minW={0}>
      <Header title={`${card.from} → ${card.to}`} meta={dot([card.date, card.travellers, card.cabin])} />
      <col gap={10}>
        {card.options.map((option, i) => (
          <FlightRow key={`${i}:${option.airline}:${option.depart}`} card={card} option={option} first={i === 0} narrow={narrow} />
        ))}
      </col>
    </col>
  );
}

function HotelTile({ card, item, width }: { card: HotelsCard; item: HotelResult; width: number }) {
  const t = useTokens();
  const { t: tr } = useI18n();
  const ratingText = useRatingText();
  const message =
    item.message ?? (item.price ? tr("app.chat.resultCards.send.hotel", { name: item.name, place: card.place, price: item.price }) : tr("app.chat.resultCards.send.hotelNoPrice", { name: item.name, place: card.place }));
  return (
    <col w={width} shrink={false} gap={8}>
      <Pressable url={item.url} label={item.name} gap={8} radius={radius.xl}>
        <Photo src={item.image} w={width} h={Math.round(width * 0.66)} label={item.name} />
        <col gap={2} minW={0} px={2}>
          <text {...BODY} weight={600} color={t.c.textStrong} nowrap truncate>
            {item.name}
          </text>
          <text {...META} color={t.c.textBase} features={TNUM} nowrap truncate>
            {dot([item.price ? tr("app.chat.resultCards.perNight", { price: item.price }) : undefined, ratingText(item.rating)])}
          </text>
          {item.summary || item.area ? (
            <text {...META} color={t.c.textWeak} maxLines={2} minH={META.lineHeight * 2}>
              {dot([item.area, item.summary])}
            </text>
          ) : null}
          {item.total ? (
            <text {...META} color={t.c.textWeak} features={TNUM} nowrap truncate>
              {tr("app.chat.resultCards.total", { price: item.total })}
            </text>
          ) : null}
        </col>
      </Pressable>
      <box px={2}>
        <Button size="sm" onPress={() => send(message)}>
          {tr("app.chat.resultCards.book")}
        </Button>
      </box>
    </col>
  );
}

function Hotels({ card, width }: { card: HotelsCard; width: number }) {
  const { tPlural } = useI18n();
  const narrow = width > 0 && width < NARROW_W;
  const tileW = narrow ? Math.max(200, Math.min(HOTEL_TILE_W + 28, Math.round(width * 0.8))) : HOTEL_TILE_W;
  const dates = card.checkIn ? [card.checkIn, card.checkOut].filter(Boolean).join(" – ") : undefined;
  return (
    <col gap={10} minW={0}>
      <Header title={card.place} meta={dot([dates, card.nights ? tPlural("app.chat.resultCards.nights", card.nights) : undefined])} />
      <Strip>
        {card.items.map((item, i) => (
          <HotelTile key={`${i}:${item.name}`} card={card} item={item} width={card.items.length === 1 ? Math.min(width || HOTEL_TILE_W, 360) : tileW} />
        ))}
      </Strip>
    </col>
  );
}

function Field({ label, value, align = "start", big = false }: { label: string; value: string; align?: "start" | "end" | "center"; big?: boolean }) {
  const t = useTokens();
  return (
    <col gap={1} align={align} minW={0}>
      <text size={fontSize.xs} color={t.c.textWeak} nowrap>
        {label}
      </text>
      <text size={big ? fontSize.lg : fontSize.base} weight={600} color={t.c.textStrong} features={TNUM} maxLines={2}>
        {value}
      </text>
    </col>
  );
}

function Perforation() {
  const t = useTokens();
  const l = cardLook(t);
  return <box w="full" h={1} borderSides={[1, 0, 0, 0]} border={l.rule} borderDash={5} />;
}

function Qr({ text }: { text: string }) {
  const { t } = useI18n();
  const src = useMemo(() => {
    try {
      return qrSvgDataUrl(text, { width: QR_SIZE * 2, margin: 0, errorCorrection: "M", dark: fixed.black, light: fixed.white });
    } catch {
      return null;
    }
  }, [text]);
  if (!src) return null;
  return (
    <box pad={8} radius={radius.lg} fill={fixed.white} shrink={false}>
      <image src={src} w={QR_SIZE} h={QR_SIZE} label={t("app.chat.resultCards.qr")} />
    </box>
  );
}

function BoardingPass({ card, narrow }: { card: BookingCard; narrow: boolean }) {
  const t = useTokens();
  const { t: tr } = useI18n();
  const codeSize = narrow ? fontSize["3xl"] : fontSize["4xl"];
  const fields = [
    card.terminal ? { label: tr("app.chat.resultCards.terminal"), value: card.terminal } : null,
    card.gate ? { label: tr("app.chat.resultCards.gate"), value: card.gate } : null,
    card.boards ? { label: tr("app.chat.resultCards.boards"), value: card.boards } : null,
    card.group ? { label: tr("app.chat.resultCards.group"), value: card.group } : null,
    card.seat ? { label: tr("app.chat.resultCards.seat"), value: card.seat } : null,
  ].filter((field): field is { label: string; value: string } => field !== null);
  const people = [
    card.passenger ? { label: tr("app.chat.resultCards.passenger"), value: card.passenger } : null,
    card.code ? { label: tr("app.chat.resultCards.confirmation"), value: card.code } : null,
    ...card.details,
  ].filter((field): field is { label: string; value: string } => field !== null);
  return (
    <>
      <row align="center" justify="between" gap={12} minW={0}>
        <text {...BODY} weight={500} color={t.c.textBase} nowrap truncate minW={0} shrink>
          {card.provider ?? card.title}
        </text>
        <text {...META} color={t.c.textWeak} features={TNUM} nowrap shrink={false}>
          {dot([card.flightNo, card.date])}
        </text>
      </row>
      {card.from && card.to ? (
        <row align="center" gap={12} minW={0}>
          <col gap={0} shrink={false}>
            <text size={codeSize} weight={600} color={t.c.textStrong} lineHeight={codeSize * 1.15} nowrap>
              {card.from}
            </text>
            <text {...META} color={t.c.textWeak} features={TNUM} nowrap>
              {card.depart ?? card.fromName ?? " "}
            </text>
          </col>
          <col grow={1} minW={24} gap={4} align="center">
            {card.duration ? (
              <text size={fontSize.xs} color={t.c.textWeak} features={TNUM} nowrap>
                {card.duration}
              </text>
            ) : null}
            <row w="full" align="center" gap={4}>
              <box grow={1} h={1} fill={cardLook(t).rule} />
              <Icon icon={PLANE} size={14} color={t.c.textWeak} />
              <box grow={1} h={1} fill={cardLook(t).rule} />
            </row>
          </col>
          <col gap={0} align="end" shrink={false}>
            <text size={codeSize} weight={600} color={t.c.textStrong} lineHeight={codeSize * 1.15} nowrap>
              {card.to}
            </text>
            <text {...META} color={t.c.textWeak} features={TNUM} nowrap>
              {card.arrive ?? card.toName ?? " "}
            </text>
          </col>
        </row>
      ) : (
        <text {...TITLE} color={t.c.textStrong}>
          {card.title}
        </text>
      )}
      {fields.length > 0 ? (
        <row justify="between" gap={10} minW={0}>
          {fields.map((field, i) => (
            <Field key={field.label} label={field.label} value={field.value} big align={i === 0 ? "start" : i === fields.length - 1 ? "end" : "center"} />
          ))}
        </row>
      ) : null}
      {card.qrText || people.length > 0 ? <Perforation /> : null}
      {card.qrText || people.length > 0 ? (
        <row align="center" gap={16} minW={0}>
          {card.qrText ? <Qr text={card.qrText} /> : null}
          <col gap={10} grow={1} minW={0}>
            {people.map((field) => (
              <Field key={field.label} label={field.label} value={field.value} />
            ))}
          </col>
        </row>
      ) : null}
    </>
  );
}

function Confirmation({ card }: { card: BookingCard }) {
  const t = useTokens();
  const { t: tr } = useI18n();
  const dates = card.checkIn ? [card.checkIn, card.checkOut].filter(Boolean).join(" – ") : card.date ? dot([card.date, card.depart]) : undefined;
  const rows = [
    dates ? { label: tr("app.chat.resultCards.dates"), value: dates } : null,
    card.from && card.to ? { label: tr("app.chat.resultCards.route"), value: `${card.from} → ${card.to}` } : null,
    card.seat ? { label: tr("app.chat.resultCards.seat"), value: card.seat } : null,
    card.passenger ? { label: card.type === "hotel" ? tr("app.chat.resultCards.guest") : tr("app.chat.resultCards.name"), value: card.passenger } : null,
    card.address ? { label: tr("app.chat.resultCards.address"), value: card.address } : null,
    ...card.details,
    card.total ? { label: tr("app.chat.resultCards.totalLabel"), value: card.total } : null,
  ].filter((row): row is { label: string; value: string } => row !== null);
  return (
    <>
      <col gap={2} minW={0}>
        {card.provider && card.provider !== card.title ? (
          <text {...META} color={t.c.textWeak} nowrap truncate>
            {card.provider}
          </text>
        ) : null}
        <text size={fontSize.lg} weight={600} color={t.c.textStrong} maxLines={2}>
          {card.title}
        </text>
        {card.code ? (
          <text {...META} color={t.c.textWeak} features={TNUM} nowrap truncate>
            {tr("app.chat.resultCards.confirmationCode", { code: card.code })}
          </text>
        ) : null}
      </col>
      {card.image ? <Photo src={card.image} w="full" h={150} label={card.title} /> : null}
      {rows.length > 0 ? (
        <col gap={6} minW={0}>
          {rows.map((row) => (
            <row key={row.label} gap={12} align="start" minW={0}>
              <text {...META} lineHeight={18} color={t.c.textWeak} w={92} shrink={false} maxLines={2}>
                {row.label}
              </text>
              <text {...BODY} lineHeight={18} color={t.c.textStrong} features={TNUM} grow={1} minW={0} maxLines={3}>
                {row.value}
              </text>
            </row>
          ))}
        </col>
      ) : null}
      {card.qrText ? (
        <>
          <Perforation />
          <row justify="center">
            <Qr text={card.qrText} />
          </row>
        </>
      ) : null}
    </>
  );
}

function Booking({ card, width }: { card: BookingCard; width: number }) {
  const t = useTokens();
  const l = cardLook(t);
  const { t: tr } = useI18n();
  const narrow = width > 0 && width < NARROW_W;
  const pass = card.type === "flight" && Boolean(card.from && card.to);
  return (
    <col w={460} maxW="full" gap={14} pt={14} pb={card.url ? 12 : 16} px={16} radius={radius["2xl"]} fill={l.ticket}>
      {pass ? <BoardingPass card={card} narrow={narrow} /> : <Confirmation card={card} />}
      {card.url ? (
        <row justify="end">
          <Button size="sm" role="link" iconRight={Icons.stella.ExternalLink} onPress={() => open(card.url)}>
            {tr("app.chat.resultCards.manage")}
          </Button>
        </row>
      ) : null}
    </col>
  );
}

function CardBody({ card, width }: { card: ResultCard; width: number }) {
  switch (card.kind) {
    case "products":
      return <Products card={card} width={width} />;
    case "flights":
      return <Flights card={card} width={width} />;
    case "hotels":
      return <Hotels card={card} width={width} />;
    case "booking":
      return <Booking card={card} width={width} />;
  }
}

/** A ```results block drawn in the reply: products, flights, hotels or a booking, each row opening its page and its button sending the pick as the user's message. */
export const ResultCards = memo(function ResultCards({ card }: { card: ResultCard }) {
  const [width, onSize] = useCardWidth();
  return (
    <col w="full" minW={0} my={2} onSize={onSize} enter={{ opacity: 0, y: 4, dur: 0.24, bounce: 0 }}>
      {width > 0 ? <CardBody card={card} width={width} /> : null}
    </col>
  );
});