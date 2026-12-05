import { SETTINGS_TAB_KEYS, type SettingsTab } from "@/global/settings/settings-tabs";
import { RouteErrorRecovery } from "../shell/RouteErrorRecovery";
import { lazyScreen } from "../kit/lazy";
import { Nothing } from "./mount";
import { RootLayout } from "./routes/root";
import { router, type RouteStore, type RouteTree, type Search } from "./route-store";

const BillingScreen = lazyScreen(() => import("../global/billing/BillingScreen"), (module) => module.BillingScreen);
const SettingsApp = lazyScreen(() => import("./settings/App"), (module) => module.SettingsApp);

type RootSearch = { dialog?: "auth" | "connect" };
type ChatSearch = { c?: string };
type SettingsSearch = { tab?: SettingsTab };

const isSettingsTab = (value: unknown): value is SettingsTab => (SETTINGS_TAB_KEYS as readonly unknown[]).includes(value);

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
    { path: "/apps/$slug", redirect: () => ({ to: "/chat" }) },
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

export const appRouter = (): RouteStore => router;
