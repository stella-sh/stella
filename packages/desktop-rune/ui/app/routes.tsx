import { useEffect } from "react";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import { useCloudApps } from "@/features/cloud/use-cloud-apps";
import { SETTINGS_TAB_KEYS, type SettingsTab } from "@/global/settings/settings-tabs";
import { look, fontSize, useTokens } from "../theme";
import { RouteErrorRecovery } from "../shell/RouteErrorRecovery";
import { lazyScreen } from "../kit/lazy";
import { Nothing } from "./mount";
import { RootLayout } from "./routes/root";
import { router, useNavigate, useParams, type RouteStore, type RouteTree, type Search } from "./route-store";

// Both routes bounce to /chat (root.tsx): Settings and Billing open as dialogs.
const BillingScreen = lazyScreen(() => import("../global/billing/BillingScreen"), (module) => module.BillingScreen);
const SettingsApp = lazyScreen(() => import("./settings/App"), (module) => module.SettingsApp);

type RootSearch = { dialog?: "auth" | "connect" };
type ChatSearch = { c?: string };
type SettingsSearch = { tab?: SettingsTab };

const isSettingsTab = (value: unknown): value is SettingsTab => (SETTINGS_TAB_KEYS as readonly unknown[]).includes(value);

function AppsStatus({ error }: { error: boolean }) {
  const t = useTokens();
  return (
    <col id="apps-screen-status" w="full" h="full" center role="status">
      <text {...look(fontSize.base, 400)} color={t.c.textWeak}>{error ? "Apps are unavailable right now." : "Opening app…"}</text>
    </col>
  );
}

function CloudAppDeepLink() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const cloudApps = useCloudApps();
  const app = cloudApps.apps.find((candidate) => candidate.slug === slug);
  useEffect(() => {
    if (cloudApps.phase === "loading") return;
    if (cloudApps.phase === "ready" && app) openCloudAppPanel(app);
    void navigate({ to: "/chat", replace: true });
  }, [app, cloudApps.phase, navigate]);
  return <AppsStatus error={cloudApps.phase === "error"} />;
}

/** desktop-ui's route ids (routes/*.tsx), drawn on Rune. */
const routeTree: RouteTree = {
  root: {
    component: RootLayout,
    validateSearch: (search: Search): RootSearch =>
      search.dialog === "auth" || search.dialog === "connect" ? { dialog: search.dialog } : {},
  },
  routes: [
    { path: "/", redirect: () => ({ to: "/chat" }) },
    {
      path: "/chat",
      component: Nothing,
      validateSearch: (search: Search): ChatSearch => (typeof search.c === "string" ? { c: search.c } : {}),
    },
    { path: "/apps" },
    { path: "/apps/$slug", component: CloudAppDeepLink },
    { path: "/billing", component: BillingScreen as unknown as () => null },
    {
      path: "/settings",
      component: SettingsApp as unknown as () => null,
      validateSearch: (search: Search): SettingsSearch => (isSettingsTab(search.tab) ? { tab: search.tab } : {}),
    },
  ],
  notFound: Nothing,
  error: RouteErrorRecovery,
};

router.setRoutes(routeTree);

/** The app's router, over this UI generation's routes. */
export const appRouter = (): RouteStore => router;
