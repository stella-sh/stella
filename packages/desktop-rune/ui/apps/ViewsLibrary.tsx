import { memo, useCallback, useMemo, useState } from "react";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { contextMenu } from "@/platform/context-menu";
import { translateNow, useT } from "@/shared/i18n";
import { showToast, Icon, IconButton, Icons, type IconData } from "../kit";
import { useTokens } from "../theme";
import { useAppsText } from "./apps-text.styles";
import { appsRowIconSize, useAppsSection } from "../global/shared/apps-section.styles";
import { iconNamed, useViewIcon } from "../views/ViewRenderer";
import { LibraryRows } from "./LibraryRows";
import { openIndexedView, prefetchIndexedView } from "./open-indexed-view";
import { hideIndexedView, setViewKind, viewKindOf } from "./view-kind";

const open = (view: IndexedView) => {
  openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
};

export function useViewKindIcon(isApp: boolean) {
  return useViewIcon(isApp ? "square-minus" : "square-plus") ?? (isApp ? Icons.stella.Minus : Icons.stella.Plus);
}

type AppsStyles = ReturnType<typeof useAppsSection>;

const ViewCard = memo(function ViewCard({
  view,
  s,
  labelText,
  focusRing,
  isApp,
  moveIcon,
  moveLabel,
  catalogReady,
}: {
  view: IndexedView;
  s: AppsStyles;
  labelText: ReturnType<typeof useAppsText>["cardLabel"];
  focusRing: { width: number; offset: number; color: string };
  isApp: boolean;
  moveIcon: IconData;
  moveLabel: string;
  catalogReady: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  void catalogReady;
  const icon = (view.icon ? iconNamed(view.icon) : null) ?? Icons.stella.AppWindowMac;
  const key = useMemo(() => view.id.replace(/[^\w-]/gu, "_").slice(-60), [view.id]);
  const handleOpen = useCallback(() => open(view), [view]);
  const handleMove = useCallback(() => void setViewKind(view, isApp ? "view" : "app"), [view, isApp]);
  const onContextMenu = useMemo(
    () =>
      contextMenu(() => [
        [
          { label: translateNow("contextMenu.open"), run: () => open(view) },
          { label: moveLabel, run: () => void setViewKind(view, isApp ? "view" : "app") },
        ],
        [{ label: translateNow("app.apps.hideView"), run: () => hideIndexedView(view) }],
      ]) as unknown as (at: { x: number; y: number }) => void,
    [view, isApp, moveLabel],
  );
  const handleHover = useCallback(
    (inside: boolean) => {
      setHovered(inside);
      if (inside) prefetchIndexedView(view);
    },
    [view],
  );
  return (
    <row {...s.appsSectionCard} onHover={handleHover} onContextMenu={onContextMenu}>
      <row id={`apps-view-${key}`} role="button" focusable focusRing={focusRing} {...s.appsSectionCardOpen} label={view.title} title={view.conversationTitle ?? undefined} onPress={handleOpen}>
        <Icon icon={icon} size={appsRowIconSize()} strokeWidth={1.7} color={s.appsSectionCardIcon.color} />
        <text {...labelText}>{view.title}</text>
      </row>
      <box {...s.appsSectionCardAction} opacity={hovered ? 1 : 0} motion={{ dur: 0.12 }}>
        <IconButton id={`apps-view-move-${key}`} icon={moveIcon} label={moveLabel} size="sm" onPress={handleMove} />
      </box>
    </row>
  );
});

export function ViewsLibrary({ views }: { views: readonly IndexedView[] }) {
  const s = useAppsSection();
  const t = useT();
  const plusFromCatalog = useViewIcon("square-plus");
  const minusFromCatalog = useViewIcon("square-minus");
  const catalogReady = plusFromCatalog !== null;
  const addIcon = plusFromCatalog ?? Icons.stella.Plus;
  const removeIcon = minusFromCatalog ?? Icons.stella.Minus;
  const addLabel = t("app.apps.addToApps");
  const removeLabel = t("app.apps.removeView");
  const labelText = useAppsText().cardLabel;
  const ring = useTokens().c.ring;
  const focusRing = useMemo(() => ({ width: 2, offset: 2, color: ring }), [ring]);
  const cards = useMemo(
    () =>
      views.map((view) => {
        const isApp = viewKindOf(view) === "app";
        return (
          <ViewCard
            key={view.id}
            view={view}
            s={s}
            labelText={labelText}
            focusRing={focusRing}
            isApp={isApp}
            moveIcon={isApp ? removeIcon : addIcon}
            moveLabel={isApp ? removeLabel : addLabel}
            catalogReady={catalogReady}
          />
        );
      }),
    [views, s, labelText, focusRing, addIcon, removeIcon, addLabel, removeLabel, catalogReady],
  );
  if (views.length === 0) return null;
  return (
    <col w="full" {...s.cloudAppsLibrary} borderSides={[0, 0, 0, 0]}>
      <col {...s.appsSectionGrid} {...s.cloudAppsLibraryGrid}>
        <LibraryRows height={40} gap={2}>
          {cards}
        </LibraryRows>
      </col>
    </col>
  );
}
