import { useNavigate } from "../../app/route-store";
import { useCallback, useEffect, useState } from "react";
import { CloudAppsSync } from "@/features/cloud/CloudAppsSync";
import { useCloudApps, type CloudAppsState } from "@/features/cloud/use-cloud-apps";
import { useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { useT } from "@/shared/i18n";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { dispatchComposeText } from "@/shared/lib/stella-orb-chat";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { CloudAppsLibrary } from "../../apps/CloudAppsLibrary";
import { ViewsLibrary } from "../../apps/ViewsLibrary";
import { BuiltInApps } from "../../apps/BuiltInApps";
import { TopInsetContext, useTopInset } from "../top-inset";
import { useIndexedViews, viewKindOf } from "../../apps/view-kind";
import { EmptyState, Icon, Icons, Notice, Segmented } from "../../kit";
import { font, fontSize, look } from "../../theme";
import { useAppsSection } from "../../global/shared/apps-section.styles";

const LOADING_TEXT = look(fontSize.sm, font.sansWeight);

const LOADING_REVEAL_MS = 400;

type Shelf = "apps" | "views";

/**
 * The Apps section: Apps lists the views that are apps (tools the user comes back to) and any
 * Cloud Apps; Views keeps every other view (reports, comparisons and other one-offs) to find again.
 * With nothing in either, it says why.
 */
export function AppsSection() {
  const s = useAppsSection();
  const cloudApps = useCloudApps();
  const views = useIndexedViews();
  const local = useLocalOwnerMode();
  // Signed out, this computer's own store keeps the views it made.
  const owned = cloudApps.signedIn || local;
  const [shelf, setShelf] = useState<Shelf>("apps");
  const inset = useTopInset();
  return (
    <col id="apps-section" {...s.appsSectionBody}>
      {owned ? <ShelfTabs shelf={shelf} onChange={setShelf} /> : null}
      <col {...s.appsSectionScroll} scrollY>
        {shelf === "apps" || !owned ? <BuiltInApps /> : null}
        <TopInsetContext.Provider value={shelf === "apps" || !owned ? 0 : inset}>
          <AppsLibraryBody state={cloudApps} owned={owned} views={views.value} viewsFailed={views.status === "error"} shelf={shelf} />
        </TopInsetContext.Provider>
      </col>
      <CloudAppsSync state={cloudApps} />
    </col>
  );
}

function ShelfTabs({ shelf, onChange }: { shelf: Shelf; onChange: (shelf: Shelf) => void }) {
  const t = useT();
  const s = useAppsSection();
  const tabs: { id: Shelf; label: string }[] = [
    { id: "apps", label: t("app.apps.tabApps") },
    { id: "views", label: t("app.apps.viewsHeading") },
  ];
  return (
    <row {...s.appsShelfTabsWrap}>
      <Segmented id="apps-shelf-tabs" role="tablist" size="sm" w="full" value={shelf} items={tabs.map((tab) => ({ value: tab.id, label: tab.label }))} onValueChange={onChange} />
    </row>
  );
}

function useDelayed(active: boolean, ms: number) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    setElapsed(false);
    if (!active) return;
    const timer = setTimeout(() => setElapsed(true), ms);
    return () => clearTimeout(timer);
  }, [active, ms]);
  return active && elapsed;
}

function AppsLibraryBody({ state, owned, views, viewsFailed, shelf }: { state: CloudAppsState; owned: boolean; views: readonly IndexedView[] | undefined; viewsFailed: boolean; shelf: Shelf }) {
  const t = useT();
  const s = useAppsSection();
  const hasViews = (views?.length ?? 0) > 0;
  // Views lead: the list shows as soon as they are in; Cloud Apps join below when an account still has them.
  const loading = owned && !hasViews && state.apps.length === 0 && ((views === undefined && !viewsFailed) || (state.signedIn && state.phase === "loading"));
  const showLoading = useDelayed(loading, LOADING_REVEAL_MS);

  if (!owned) return <EmptyState motif="apps" title={t("app.apps.signedOutTitle")} body={t("app.apps.signedOutBody")} action={{ label: t("common.signIn"), icon: Icons.stella.LogIn, onClick: () => openSignInDialogFrom("capability") }} />;
  if (hasViews || state.apps.length > 0) {
    const listed = (views ?? []).filter((view) => (viewKindOf(view) === "app") === (shelf === "apps"));
    // Cloud Apps (from before views) are apps.
    const cloudApps = shelf === "apps" ? state.apps : [];
    if (listed.length === 0 && cloudApps.length === 0) return shelf === "apps" ? <AppsEmpty hasViews /> : <EmptyState id="apps-views-empty" motif="views" title={t("app.apps.viewsEmptyTitle")} body={t("app.apps.viewsEmptyBody")} />;
    return (
      <>
        <ViewsLibrary views={listed} />
        {cloudApps.length > 0 ? <CloudAppsLibrary state={{ ...state, phase: "ready" } as CloudAppsState} heading={t("app.apps.cloudAppsHeading")} /> : null}
        {state.phase === "error" ? (
          <row {...s.appsSectionRefreshError}>
            <Notice size="sm" role="alert" actions={[{ label: t("app.apps.retry"), onPress: state.retry }]}>
              {t("app.apps.refreshError")}
            </Notice>
          </row>
        ) : null}
      </>
    );
  }
  if (!loading && viewsFailed) {
    return <EmptyState motif="apps" title={t("app.apps.loadErrorTitle")} body={t("app.apps.loadErrorBody")} action={{ label: t("app.apps.retry"), icon: Icons.stella.RefreshCw, onClick: state.retry }} />;
  }
  if (!loading) {
    return shelf === "views" ? (
      <EmptyState id="apps-views-empty" motif="views" title={t("app.apps.viewsEmptyTitle")} body={t("app.apps.viewsEmptyBody")} />
    ) : (
      <AppsEmpty />
    );
  }
  return (
    <row {...s.appsSectionLoading} role="status" opacity={showLoading ? 1 : 0} motion={{ dur: 0.2 }}>
      <Icon icon={Icons.stella.LoaderCircle} size={15} strokeWidth={2} color={s.appsSectionLoading.color} spin={1.1} />
      <text {...LOADING_TEXT} color={s.appsSectionLoading.color}>
        {t("app.apps.loading")}
      </text>
    </row>
  );
}

function AppsEmpty({ hasViews = false }: { hasViews?: boolean }) {
  const navigate = useNavigate();
  const t = useT();
  const compose = useCallback(
    (text: string) => {
      void navigate({ to: "/chat" }).then(() => {
        requestAnimationFrame(() => dispatchComposeText({ text }));
      });
    },
    [navigate],
  );
  return (
    <EmptyState
      motif="apps"
      title={t("app.apps.emptyTitle")}
      body={t(hasViews ? "app.apps.emptyBodyWithViews" : "app.apps.emptyBody")}
      action={{ label: t("app.apps.exampleHabits"), icon: Icons.stella.Wand2, onClick: () => compose(t("app.apps.exampleHabitsPrompt")) }}
      secondaryAction={{ label: t("app.apps.exampleIdeas"), icon: Icons.stella.Lightbulb, onClick: () => compose(t("app.apps.exampleIdeasPrompt")) }}
    />
  );
}
