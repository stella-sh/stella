import { Dialog, DialogBody, DialogCloseButton, focusRingFor } from "../../kit";
import { useTokens } from "../../theme";
import { usePlanUsageDialog } from "./plan-usage-dialog.styles";
import { useBillingScreen } from "./BillingScreen.styles";
import { preloadUsageSurface } from "../../usage/usage-cache";
import { useRef, useState } from "react";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { CloudBoundary } from "@/features/cloud/CloudBoundary";
import { SettingsTabContent } from "../../settings/parts";
import { useT } from "@/shared/i18n";

const BillingPanel = lazyScreen(() => import("./BillingScreen"), (module) => module.BillingPanel);
const ProviderAccountsCard = lazyScreen(() => import("../cloud/ProviderAccountsCard"), (module) => module.ProviderAccountsCard);
const UsagePanel = lazyScreen(() => import("../../usage/App"), (module) => module.UsagePanel);

const TABS = [
  { key: "plan", labelKey: "billing.v3.plan.title" },
  { key: "ai", labelKey: "settings.tabs.ai" },
  { key: "usage", labelKey: "billing.v3.usage.title" },
] as const;

type PlanUsageTab = (typeof TABS)[number]["key"];

type PlanUsageDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function PlanUsageDialog({ open, onOpenChange }: PlanUsageDialogProps) {
  const s = usePlanUsageDialog();
  const t = useT();
  const b = useBillingScreen();
  const [tab, setTab] = useState<PlanUsageTab>("plan");
  const focusRing = focusRingFor(useTokens());
  const Panel = tab === "plan" ? BillingPanel : tab === "ai" ? ProviderAccountsCard : UsagePanel;
  const ready = useLazyReady(open, Panel);
  const shown = useRef(false);
  if (!open) shown.current = false;
  else if (ready) shown.current = true;

  return (
    <Dialog id="plan-usage-dialog" open={shown.current} onOpenChange={onOpenChange} size="xl" focusSelf instant label={t("shell.accountMenu.planUsage")}>
        <row w="full" shrink={false} justify="between" align="center" {...s.planUsageDialogHeader}>
          <row {...s.planUsageTabs} role="tablist" label={t("billing.planUsage.tabsLabel")}>
            {TABS.map(({ key, labelKey }) => {
              const active = tab === key;
              const preload = key === "usage" ? () => preloadUsageSurface("7d") : undefined;
              return (
                <col
                  focusable
                  focusRing={focusRing}
                  {...s.planUsageTabsItem}
                  {...(active ? s.planUsageTabsItemActive : null)}
                  key={key}
                  role="tab"
                  id={`plan-usage-tab-${key}`}
                  selected={active}
                  onHover={preload ? (inside: boolean) => { if (inside) preload(); } : undefined}
                  onFocus={preload ? (focused: boolean) => { if (focused) preload(); } : undefined}
                  onPress={() => setTab(key)}
                >
                  <text {...s.planUsageTabsItemText} color={active ? s.planUsageTabsItemActive.color : s.planUsageTabsItem.color}>{t(labelKey)}</text>
                  <box {...s.planUsageTabsDot} opacity={active ? 1 : 0} scale={active ? 1 : 0} />
                </col>
              );
            })}
          </row>
          <DialogCloseButton />
        </row>
        <DialogBody id={`plan-usage-panel-${tab}`}><col w="full" role="tabpanel" {...s.planUsageDialogBody}>
          {ready ? (
            tab === "ai" ? (
              <col w="full" py={16}>
                <SettingsTabContent>
                  <CloudBoundary>
                    <ProviderAccountsCard />
                  </CloudBoundary>
                </SettingsTabContent>
              </col>
            ) : (
              <Panel />
            )
          ) : (
            <col {...b.billingPanel} {...b.billingPanelLoading} aria-busy="true" />
          )}
        </col></DialogBody>
    </Dialog>
  );
}
