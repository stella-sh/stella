import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  noteProduct,
  noteText,
  noteTitle,
  releaseDateLabel,
  releaseDayLabel,
  releaseDays,
  releaseHeadline,
  releaseDemoUrl,
  releaseKey,
  releaseLayout,
  localizeRelease,
  stellaReleases,
  withPublishTimes,
  type StellaRelease,
  type StellaReleaseDay,
  type StellaReleaseDemo,
  type StellaReleaseFeature,
  type StellaReleaseNote,
  type StellaReleaseProduct,
} from "@stella/contracts/stella-releases";
import { Icon, Icons, withStroke } from "../../kit";
import { useLocale, useT } from "@/shared/i18n";
import { useWhatsNewSelected, whatsNewDialog } from "@/features/whats-new/whats-new-store";
import { useSelfHostedServer } from "@/platform/backend/server-discovery";
import { useInterfacePreferences } from "@/shared/lib/interface-preferences";
import { prefersReducedMotion } from "@/shared/lib/device-perf";
import { demoPoster } from "./demo-posters.gen";
import { usePublishTimes } from "./publish-times";
import { useTokens } from "../../theme";
import { DEMO_RADIUS, DETAIL_WIDTH, DETAIL_PADDING, GALLERY_GAP, GALLERY_MIN_TILE, RAIL_WIDTH, useWhatsNew } from "./whats-new.styles";

const PRODUCT_LABEL: Record<StellaReleaseProduct, string> = {
  Mobile: "shell.whatsNew.product.mobile",
  Launcher: "shell.whatsNew.product.launcher",
  Backend: "shell.whatsNew.product.backend",
};

const LIST_KEYS = ["ArrowDown", "ArrowUp", "Home", "End"];
const LIST_ID = "whats-new-list";
const PANE_ID = "whats-new-detail";
const INITIAL_RAIL_DAYS = 24;
const RAIL_CHUNK_DAYS = 36;
const dayId = (key: string) => `whats-new-day-${key}`;
const itemId = (key: string) => `whats-new-item-${key}`;

const shortDayLabelCache = new Map<string, string>();
const cachedShortDayLabel = (day: StellaReleaseDay, locale: string): string => {
  const cacheKey = `${locale}\0${day.key}`;
  let label = shortDayLabelCache.get(cacheKey);
  if (label === undefined) {
    label = releaseDayLabel(day, locale, "short");
    shortDayLabelCache.set(cacheKey, label);
  }
  return label;
};

const dayTitlesCache = new Map<string, string>();
const cachedDayTitles = (day: StellaReleaseDay, locale: string): string => {
  const cacheKey = `${locale}\0${day.key}`;
  let titles = dayTitlesCache.get(cacheKey);
  if (titles === undefined) {
    titles = day.releases.map((release) => releaseHeadline(localizeRelease(release, locale))).join(" · ");
    dayTitlesCache.set(cacheKey, titles);
  }
  return titles;
};

const Notes = memo(function Notes({ notes, variant }: { notes: readonly StellaReleaseNote[]; variant: "highlights" | "more" }) {
  const s = useWhatsNew();
  const t = useT();
  const text = variant === "highlights" ? s.whatsNewNoteHighlightText : s.whatsNewNoteMoreText;
  return (
    <col w="full" {...(variant === "highlights" ? s.whatsNewNotesHighlights : s.whatsNewNotesMore)} role="list">
      {notes.map((note, index) => {
        const product = noteProduct(note);
        return (
          <row key={index} {...s.whatsNewNote} role="listitem">
            <box {...(variant === "highlights" ? s.whatsNewDotHighlight : s.whatsNewDotMore)} />
            {product ? (
              <text {...text} spans={[{ t: `${t(PRODUCT_LABEL[product])} `, w: s.whatsNewProduct.weight as number, c: s.whatsNewProduct.color as string }, { t: noteText(note) }]} />
            ) : (
              <text {...text}>{noteText(note)}</text>
            )}
          </row>
        );
      })}
    </col>
  );
});

const DEMO_ORIGIN = import.meta.env.VITE_STELLA_WEB_URL?.trim() || undefined;
const DEMO_LOAD_TRIES = 3;
const DEMO_READY_MS = 4000;
const DEMO_MOUNT_DELAY_MS = 180;

const ReleaseDemo = ({ demo, columns = 1 }: { demo: StellaReleaseDemo; columns?: number }) => {
  const tokens = useTokens();
  const { reduceMotion } = useInterfacePreferences();
  const theme = tokens.dark ? "dark" : "light";
  const reduced = reduceMotion === "on" || (reduceMotion === "system" && prefersReducedMotion());
  const url = releaseDemoUrl(demo, { ...(DEMO_ORIGIN ? { origin: DEMO_ORIGIN } : {}), theme, motion: reduced ? "reduce" : "full" });
  return <DemoFrame key={url} demo={demo} url={`${url}&play=on-show`} theme={theme} reduced={reduced} columns={columns} />;
};

const DemoFrame = ({
  demo,
  url,
  theme,
  reduced,
  columns,
}: {
  demo: StellaReleaseDemo;
  url: string;
  theme: "dark" | "light";
  reduced: boolean;
  columns: number;
}) => {
  const s = useWhatsNew();
  const [poster, setPoster] = useState(() => {
    const column = Math.min(DETAIL_WIDTH, window.innerWidth - 16 - RAIL_WIDTH - 2 * DETAIL_PADDING);
    return demoPoster(demo.id, theme, reduced, (column - GALLERY_GAP * (columns - 1)) / columns - 2);
  });
  const [mountWebview, setMountWebview] = useState(() => !poster);
  useEffect(() => {
    if (mountWebview) return;
    const timer = setTimeout(() => setMountWebview(true), DEMO_MOUNT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [mountWebview]);
  const [failed, setFailed] = useState(false);
  const [gone, setGone] = useState(false);
  const [stopped, setStopped] = useState(false);
  const giveUp = () => (poster ? setStopped(true) : setGone(true));
  const documentReady = useRef(false);
  const painted = useRef(false);
  const [shown, setShown] = useState(false);
  const readyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(readyTimer.current), []);
  // A frame mounted while its window is still opening (What's New restored at launch) fails once.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (attempt === 0) return;
    const timer = setTimeout(() => setFailed(false), 600);
    return () => clearTimeout(timer);
  }, [attempt]);
  const frameId = `whats-new-demo-${demo.id}-${attempt}`;
  useEffect(() => {
    if (shown) void stella.engine.webview.post(frameId, { stellaDemo: "show" });
  }, [shown, frameId]);
  const handleSize = useCallback(
    ({ w }: { w: number }) => {
      const next = demoPoster(demo.id, theme, reduced, w - 2);
      setPoster((prev) => (prev === next ? prev : next));
    },
    [demo.id, reduced, theme],
  );
  if (gone) return null;
  return (
    <box {...s.whatsNewDemo} onSize={handleSize}>
      {/* Keep the actual first frame behind the webview, including the compositor's
          gap between releasing an overlaid cover and presenting the first page surface. */}
      {poster ? <image src={poster} absolute={{ left: 1, top: 1, right: 1, bottom: 1 }} fit="stretch" radius={DEMO_RADIUS - 1} enter={{}} exit={{}} inert /> : null}
      {mountWebview && !failed && !stopped && <webview
        key={attempt}
        id={frameId}
        absolute={{ left: 1, top: 1, right: 1, bottom: 1 }}
        corners={[DEMO_RADIUS - 1, DEMO_RADIUS - 1, DEMO_RADIUS - 1, DEMO_RADIUS - 1]}
        url={url}
        label={demo.label}
        transparent
        onLoad={(e) => {
          if (e.phase !== "finished") return;
          // A native webview can finish twice for the same URL. Handshake with
          // each document without restoring the cover over an already visible one.
          void stella.engine.webview.post(frameId, { stellaDemo: "ping" });
          clearTimeout(readyTimer.current);
          if (!documentReady.current) readyTimer.current = setTimeout(() => {
            if (!documentReady.current) giveUp();
          }, DEMO_READY_MS);
        }}
        onMessage={(m) => {
          const phase = (m.data as { stellaDemo?: unknown } | null)?.stellaDemo;
          if (phase === "ready") {
            // A clipped or offscreen page can answer ping while its frame callbacks
            // are suspended. Keep it mounted behind the poster until it can paint.
            documentReady.current = true;
            clearTimeout(readyTimer.current);
            void stella.engine.webview.post(frameId, { stellaDemo: "prepare" });
            return;
          }
          if (phase !== "painted") return;
          if (painted.current) void stella.engine.webview.post(frameId, { stellaDemo: "show" });
          documentReady.current = true;
          painted.current = true;
          clearTimeout(readyTimer.current);
          setShown(true);
        }}
        onError={() => {
          documentReady.current = false;
          painted.current = false;
          setShown(false);
          clearTimeout(readyTimer.current);
          if (attempt + 1 < DEMO_LOAD_TRIES) {
            setFailed(true);
            setAttempt(attempt + 1);
          } else giveUp();
        }}
      />}
      {/* A cover: the pointer and wheel stay with the notes, as the site's frame takes none, and it
          hides the page until it has painted its first frame. It stops a point short of the page's
          bottom edge while it covers: the engine hides a native view that one element covers
          entirely, and a hidden page draws no frames to report. That row is the page's own
          background, the cover's colour. */}
      <box absolute={{ left: 1, top: 1, right: 1, bottom: shown || stopped ? 1 : 2 }} {...(!shown ? { fill: s.whatsNewDemo.fill, radius: DEMO_RADIUS - 1, clip: DEMO_RADIUS - 1 } : {})}>
        {!shown && poster ? <image src={poster} absolute={{ left: 0, top: 0, right: 0, bottom: stopped ? 0 : -1 }} fit="stretch" radius={DEMO_RADIUS - 1} enter={{}} exit={{}} inert /> : null}
      </box>
    </box>
  );
};

/**
 * On Linux a web frame is a Wayland subsurface on the engine's own connection, and before engine
 * feature `webview-sync-safe` NVIDIA's explicit sync made the first page shown a protocol error
 * that closed that connection: opening a release with a demo took Stella down. Older engines on
 * Linux get the notes without demos.
 */
const DEMO_FRAMES_SAFE =
  typeof process === "undefined" ||
  process.platform !== "linux" ||
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("webview-sync-safe");

const MoreNotes = memo(function MoreNotes({ notes }: { notes: readonly StellaReleaseNote[] }) {
  const s = useWhatsNew();
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <col {...s.whatsNewMore}>
      <row
        role="button"
        focusable
        expanded={open}
        hoverGroup
        {...s.whatsNewMoreToggle}
        onPress={() => setOpen((value) => !value)}
      >
        <text {...s.whatsNewMoreTitle}>{t("shell.whatsNew.moreInRelease")}</text>
        <text {...s.whatsNewMoreCount}>{String(notes.length)}</text>
        <box shrink={false} rotate={open ? Math.PI : 0} motion={{ dur: 0.2, bounce: 0 }}>
          <Icon icon={withStroke(Icons.stella.ChevronDown, 2)} size={13} color={s.whatsNewMoreCount.color} />
        </box>
      </row>
      {open ? (
        <col w="full" pt={6} enter={{ opacity: 0, dur: 0.2, bounce: 0 }} exit={{ opacity: 0, dur: 0.16, bounce: 0 }}>
          <Notes notes={notes} variant="more" />
        </col>
      ) : null}
    </col>
  );
});

const DemoGallery = memo(function DemoGallery({ demos }: { demos: readonly StellaReleaseDemo[] }) {
  const s = useWhatsNew();
  const [width, setWidth] = useState(DETAIL_WIDTH);
  const handleSize = useCallback(({ w }: { w: number }) => setWidth((prev) => (Math.abs(prev - w) < 1 ? prev : w)), []);
  const paired = demos.length > 1 && (width - GALLERY_GAP) / 2 >= GALLERY_MIN_TILE;
  const lead = paired && demos.length % 2 === 1 ? demos[0] : undefined;
  const rest = lead ? demos.slice(1) : demos;
  const rows: StellaReleaseDemo[][] = [];
  for (let index = 0; index < rest.length; index += paired ? 2 : 1) rows.push(rest.slice(index, index + (paired ? 2 : 1)));
  const tile = (demo: StellaReleaseDemo, columns: number) => (
    <col key={demo.id} grow={1} basis={0} minW={0} {...s.whatsNewGalleryItem}>
      <ReleaseDemo demo={demo} columns={columns} />
      {demos.length > 1 ? <text w="full" {...s.whatsNewCaption}>{demo.label}</text> : null}
    </col>
  );
  return (
    <col w="full" {...s.whatsNewGallery} onSize={handleSize}>
      {lead ? <row w="full">{tile(lead, 1)}</row> : null}
      {rows.map((row) => (
        <row key={row[0]!.id} w="full" align="start" gap={GALLERY_GAP}>
          {row.map((demo) => tile(demo, paired ? 2 : 1))}
        </row>
      ))}
    </col>
  );
});

const Feature = memo(function Feature({ feature }: { feature: StellaReleaseFeature }) {
  const s = useWhatsNew();
  const t = useT();
  const title = noteTitle(feature.note);
  const product = noteProduct(feature.note);
  const text = noteText(feature.note);
  const style = title ? s.whatsNewFeatureText : s.whatsNewFeatureLead;
  return (
    <col w="full" {...s.whatsNewFeature}>
      {title ? <text w="full" {...s.whatsNewFeatureTitle}>{title}</text> : null}
      {product ? (
        <text w="full" {...style} spans={[{ t: `${t(PRODUCT_LABEL[product])} `, w: s.whatsNewProduct.weight as number, c: s.whatsNewProduct.color as string }, { t: text }]} />
      ) : (
        <text w="full" {...style}>{text}</text>
      )}
      <ReleaseDemo demo={feature.demo} />
    </col>
  );
});

const ReleaseEntry = memo(function ReleaseEntry({
  release,
  locale,
  selfHosted,
}: {
  release: StellaRelease;
  locale: string;
  selfHosted: boolean;
}) {
  const s = useWhatsNew();
  const shown = useMemo(() => localizeRelease(release, locale), [release, locale]);
  const { gallery, features, highlights, more } = useMemo(
    () => releaseLayout(shown, { demos: !selfHosted && DEMO_FRAMES_SAFE }),
    [shown, selfHosted],
  );
  const dateline = useMemo(() => releaseDateLabel(release, locale), [release, locale]);
  return (
    <col id={itemId(releaseKey(release))} w="full" {...s.whatsNewRelease}>
      <col w="full" {...s.whatsNewReleaseHead}>
        <text w="full" {...s.whatsNewReleaseTime}>{dateline}</text>
        <text w="full" {...s.whatsNewReleaseTitle}>{releaseHeadline(shown)}</text>
      </col>
      {gallery.length > 0 ? <DemoGallery demos={gallery} /> : null}
      {features.length > 0 ? (
        <col w="full" {...s.whatsNewFeatures}>
          {features.map((feature) => (
            <Feature key={`${releaseKey(release)}:${feature.demo.id}`} feature={feature} />
          ))}
        </col>
      ) : null}
      {highlights.length > 0 ? <Notes notes={highlights} variant="highlights" /> : null}
      {more.length > 0 ? highlights.length > 0 || features.length > 0 ? <MoreNotes notes={more} /> : <Notes notes={more} variant="more" /> : null}
    </col>
  );
});

const DayRailRow = memo(function DayRailRow({
  day,
  locale,
  active,
}: {
  day: StellaReleaseDay;
  locale: string;
  active: boolean;
}) {
  const s = useWhatsNew();
  const date = cachedShortDayLabel(day, locale);
  const titles = cachedDayTitles(day, locale);
  const handlePress = useCallback(() => whatsNewDialog.select(day.key), [day.key]);
  return (
    <row
      id={dayId(day.key)}
      role="tab"
      selected={active}
      label={`${date} ${titles}`}
      focusable
      hoverGroup
      align="center"
      {...s.whatsNewItem}
      {...(active ? s.whatsNewItemActive : null)}
      onPress={handlePress}
    >
      <col w="full" gap={2}>
        <text w="full" {...s.whatsNewItemTitle} {...(active ? s.whatsNewItemTitleActive : null)}>{date}</text>
        <text w="full" {...s.whatsNewItemDate} {...(active ? s.whatsNewItemDateActive : null)}>{titles}</text>
      </col>
    </row>
  );
});

export const ReleaseHistory = () => {
  const s = useWhatsNew();
  const t = useT();
  const locale = useLocale();
  const selfHosted = useSelfHostedServer();
  const chosen = useWhatsNewSelected();
  const publishTimes = usePublishTimes();
  const days = useMemo(
    () => releaseDays(withPublishTimes(stellaReleases, publishTimes)),
    [publishTimes],
  );
  const selectedIndex = useMemo(() => {
    if (!chosen) return 0;
    const found = days.findIndex(
      (day) => day.key === chosen || day.releases.some((release) => releaseKey(release) === chosen),
    );
    return found >= 0 ? found : 0;
  }, [chosen, days]);
  const selected = days[selectedIndex];
  const selectedKey = selected?.key ?? null;
  // Pin the implicit first day too: the next host may have a newer release at the top.
  useEffect(() => {
    if (!chosen && selectedKey) whatsNewDialog.select(selectedKey);
  }, [chosen, selectedKey]);
  const [renderedCount, setRenderedCount] = useState(() =>
    Math.min(days.length, Math.max(INITIAL_RAIL_DAYS, selectedIndex + 12)),
  );
  const effectiveRenderedCount = Math.min(
    days.length,
    Math.max(renderedCount, selectedIndex + 12),
  );
  const pendingFocusKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (effectiveRenderedCount >= days.length) return;
    const timer = window.setTimeout(() => {
      setRenderedCount((count) => Math.min(days.length, Math.max(count, effectiveRenderedCount) + RAIL_CHUNK_DAYS));
    }, 16);
    return () => window.clearTimeout(timer);
  }, [days.length, effectiveRenderedCount]);

  const target = selected && chosen && chosen !== selected.key && releaseKey(selected.releases[0]!) !== chosen ? chosen : null;
  const firstRender = useRef(true);

  useEffect(() => {
    if (target) void stella.engine.scroll.intoView(itemId(target)).catch(() => {});
    else void stella.engine.scroll.to(PANE_ID, 0, { spring: 0 });
  }, [selectedKey, target]);

  // On a retained window the modal takes focus at first layout, after mount effects.
  const focusInitialDay = useCallback(() => {
    if (!firstRender.current || !selectedKey) return;
    firstRender.current = false;
    void stella.engine.focus(dayId(selectedKey));
  }, [selectedKey]);

  useEffect(() => {
    if (!selectedKey) return;
    if (pendingFocusKeyRef.current === selectedKey) {
      pendingFocusKeyRef.current = null;
      void stella.engine.focus(dayId(selectedKey), true);
    }
    void stella.engine.scroll.intoView(dayId(selectedKey));
  }, [selectedKey, effectiveRenderedCount]);

  const move = useCallback(
    (key: string) => {
      if (!selected) return;
      const nextIndex = { ArrowDown: selectedIndex + 1, ArrowUp: selectedIndex - 1, Home: 0, End: days.length - 1 }[key] ?? -1;
      const next = days[nextIndex];
      if (!next) return;
      if (nextIndex >= effectiveRenderedCount) {
        pendingFocusKeyRef.current = next.key;
        setRenderedCount(Math.min(days.length, nextIndex + 12));
        whatsNewDialog.select(next.key);
        return;
      }
      whatsNewDialog.select(next.key);
      void stella.engine.focus(dayId(next.key), true);
    },
    [days, effectiveRenderedCount, selected, selectedIndex],
  );

  const visibleDays = useMemo(
    () => (effectiveRenderedCount >= days.length ? days : days.slice(0, effectiveRenderedCount)),
    [days, effectiveRenderedCount],
  );
  const selectedDayTitle = useMemo(
    () => (selected ? releaseDayLabel(selected, locale) : ""),
    [locale, selected],
  );

  return (
    <row {...s.whatsNew}>
      <col {...s.whatsNewRail} role="navigation" label={t("shell.whatsNew.releases")}>
        <text {...s.whatsNewTitle}>{t("shell.whatsNew.title")}</text>
        <col id={LIST_ID} onSize={focusInitialDay} w="full" {...s.whatsNewList} role="tablist" keys={LIST_KEYS} onKey={({ key }) => move(key)}>
          {visibleDays.map((day) => (
            <DayRailRow key={day.key} day={day} locale={locale} active={day.key === selectedKey} />
          ))}
        </col>
      </col>
      <col id={PANE_ID} role="tabpanel" label={selectedDayTitle} {...s.whatsNewPane}>
        {selected ? (
          <col {...s.whatsNewDetail}>
            {selected.releases.map((release, index) => (
              <col key={releaseKey(release)} w="full">
                {index > 0 ? <box {...s.whatsNewDivider} /> : null}
                <ReleaseEntry release={release} locale={locale} selfHosted={selfHosted} />
              </col>
            ))}
          </col>
        ) : null}
      </col>
    </row>
  );
};
