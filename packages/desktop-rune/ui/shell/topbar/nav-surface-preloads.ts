type PreloadKey =
  | "auth"
  | "billing"
  | "connect"
  | "email"
  | "models-picker"
  | "settings";

const preloaded = new Set<PreloadKey>();

const runOnce = (key: PreloadKey, load: () => Promise<unknown>) => {
  if (preloaded.has(key)) return;
  preloaded.add(key);
  void load().catch(() => {
    preloaded.delete(key);
  });
};

export const preloadAuthDialog = () =>
  runOnce("auth", () => import("@/global/auth/AuthDialog"));

export const preloadBillingScreen = () =>
  runOnce("billing", () =>
    Promise.all([
      import("@/global/billing/PlanUsageDialog"),
      import("@/global/billing/BillingScreen"),
    ]),
  );

export const preloadModelsPicker = () =>
  runOnce("models-picker", async () => {
    const mod = await import("@/settings/AgentModelPicker");
    mod.warmAgentModelPickerCache();
    const { preloadModelCatalogCache } = await import(
      "@/global/settings/hooks/use-model-catalog"
    );
    preloadModelCatalogCache();
  });

export const preloadSettingsScreen = () => {
  runOnce("settings", () => import("@/settings/SettingsView"));
};

export const preloadEmailSection = () => {
  runOnce("email", async () => {
    const mod = await import("@/shell/sidebar-sections/EmailSection");
    mod.preloadEmailWorkspace();
  });
};

export const preloadNavSurfaceRoute = (appId: string) => {
  if (appId === "settings") {
    preloadSettingsScreen();
  }
};
