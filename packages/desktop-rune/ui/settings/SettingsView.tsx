import { SettingsTabContent as TabColumn } from "./parts";
import { useSettings } from "./settings.styles";
import { SettingsScreenScope } from "../global/shared/pill.styles";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { LegalDocument } from "@stella/contracts/legal-text";
import { SettingsPanel } from "./SettingsPanel";
import { SettingsSearch } from "./SettingsSearch";
import { SettingsBarNav, SettingsRailNav } from "./SettingsNav";
import { SettingsSearchResults } from "./SettingsSearchResults";
import {
  availableSettingsTabs,
  SETTINGS_TAB_KEYS,
  type SettingsTab,
} from "@/global/settings/settings-tabs";
import { useViewState } from "@/platform/view-state/view-state";
import { GeneralTab } from "./tabs/GeneralTab";
import { AI_PLANS, type ScoredSettingsSearchEntry } from "@/global/settings/lib/settings-search-index";
import { aiPlansDialog } from "@/global/ai-plans/ai-plans-dialog-store";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { useT } from "@/shared/i18n";
import {
  clearPendingSettingsCard,
  requestSettingsCard,
} from "./settings-card-targets";
import { platformCapabilities } from "@/platform/capabilities";
import { useTopInset } from "../shell/top-inset";

const AccountTab = lazy(() =>
  import("./tabs/AccountTab").then((module) => ({ default: module.AccountTab })),
);
const AudioTab = lazy(() =>
  import("./AudioTab").then((module) => ({ default: module.AudioTab })),
);
const ConnectorsTab = lazy(() =>
  import("./tabs/ConnectorsTab").then((module) => ({ default: module.ConnectorsTab })),
);
const PrivacyTab = lazy(() =>
  import("./tabs/PrivacyTab").then((module) => ({ default: module.PrivacyTab })),
);
const ShortcutsTab = lazy(() =>
  import("./tabs/ShortcutsTab").then((module) => ({ default: module.ShortcutsTab })),
);

const SecureValuesCard = lazy(() =>
  import("./tabs/SecureValuesCard").then((module) => ({
    default: module.SecureValuesCard,
  })),
);

const LegalDialog = lazy(() =>
  import("../global/legal/LegalDialog").then((m) => ({
    default: m.LegalDialog,
  })),
);

const NARROW_WIDTH = 720;

export type { SettingsTab };

interface SettingsScreenProps {
  activeTab?: SettingsTab;
  onActiveTabChange?: (tab: SettingsTab) => void;
  onSignOut?: () => void;
  embedded?: boolean;
}

export const SettingsScreen = ({
  activeTab: activeTabProp,
  onActiveTabChange,
  onSignOut,
  embedded = false,
}: SettingsScreenProps) => {
  const s = useSettings();
  const [selectedTab, setSelectedTab] = useViewState<SettingsTab>(
    "settings.tab",
    "general",
    (value) => (SETTINGS_TAB_KEYS as readonly unknown[]).includes(value),
  );
  const [activeLegalDoc, setActiveLegalDoc] = useState<LegalDocument | null>(
    null,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const t = useT();

  const activeTab = activeTabProp ?? selectedTab;

  const deferredQuery = useDeferredValue(searchQuery);
  const isSearching = deferredQuery.trim().length > 0;
  const isSearchingRef = useRef(isSearching);
  isSearchingRef.current = isSearching;

  const handleTabClick = useCallback(
    (next: SettingsTab) => {
      if (activeTabProp === undefined) {
        setSelectedTab(next);
      }
      onActiveTabChange?.(next);
    },
    [activeTabProp, onActiveTabChange, setSelectedTab],
  );

  const handleResultSelect = useCallback(
    (result: ScoredSettingsSearchEntry) => {
      setSearchQuery("");
      if (result.tab === AI_PLANS) {
        settingsDialog.close();
        aiPlansDialog.open();
        return;
      }
      handleTabClick(result.tab);
      requestSettingsCard(result.cardKey);
    },
    [handleTabClick],
  );

  const handleClearSearch = useCallback(() => {
    setSearchQuery("");
  }, []);

  useEffect(() => clearPendingSettingsCard, []);

  const [narrow, setNarrow] = useState(embedded);
  const measure = useCallback(
    (r: { w: number }) => {
      if (!embedded) setNarrow(r.w < NARROW_WIDTH);
    },
    [embedded],
  );

  const tabs = useMemo(
    () => availableSettingsTabs(platformCapabilities.website),
    [],
  );
  const handleNavSelect = useCallback(
    (tab: SettingsTab) => {
      if (isSearchingRef.current) setSearchQuery("");
      clearPendingSettingsCard();
      handleTabClick(tab);
    },
    [handleTabClick],
  );
  const navActiveTab = isSearching ? null : activeTab;
  const titleLabel = t("settings.title");

  const inset = useTopInset();
  const nav = narrow ? s.settingsLayoutBar_settingsNav : s.settingsLayoutRail_settingsNav;
  const Layout = narrow ? "col" : "row";
  return (
    <>
      <col {...s.settingsScreen} onLayout={measure}>
        <SettingsScreenScope.Provider value={true}>
        <Layout {...s.settingsLayout}>
          <col {...nav} pt={(nav.pt ?? 0) + inset}>
            <SettingsSearch value={searchQuery} onChange={setSearchQuery} />
            {narrow ? (
              <SettingsBarNav tabs={tabs} activeTab={navActiveTab} onSelect={handleNavSelect} label={titleLabel} />
            ) : (
              <SettingsRailNav tabs={tabs} activeTab={navActiveTab} onSelect={handleNavSelect} label={titleLabel} />
            )}
          </col>
          <SettingsPanel narrow={narrow} topInset={narrow ? 0 : inset} scrollResetKey={isSearching ? "search" : activeTab}>
            {isSearching ? (
              <SettingsSearchResults query={deferredQuery} onSelect={handleResultSelect} onClear={handleClearSearch} />
            ) : (
              <col id={`settings-tabpanel-${activeTab}`} role="tabpanel" enter="none" exit="none">
                <SettingsTabContent activeTab={activeTab} onSignOut={onSignOut} onOpenLegal={setActiveLegalDoc} />
              </col>
            )}
          </SettingsPanel>
        </Layout>
        </SettingsScreenScope.Provider>
      </col>
      {activeLegalDoc ? (
        <Suspense fallback={null}>
          <LegalDialog document={activeLegalDoc} onOpenChange={(open) => {
              if (!open) setActiveLegalDoc(null);
            }} />
        </Suspense>
      ) : null}
    </>
  );
};

interface SettingsTabContentProps {
  activeTab: SettingsTab;
  onSignOut?: () => void;
  onOpenLegal: (doc: LegalDocument) => void;
}

function SettingsTabContent({
  activeTab,
  onSignOut,
  onOpenLegal,
}: SettingsTabContentProps) {
  const s = useSettings();
  return (
    <col {...s.settingsPanelContent}>
      {activeTab === "general" ? (
        <GeneralTab />
      ) : (
        <Suspense fallback={null}>
          {activeTab === "shortcuts" && platformCapabilities.shortcuts ? (
            <ShortcutsTab />
          ) : activeTab === "connectors" && platformCapabilities.nativeSettings ? (
            <ConnectorsTab />
          ) : activeTab === "account" ? (
            <AccountTab onSignOut={onSignOut} onOpenLegal={onOpenLegal} />
          ) : activeTab === "audio" ? (
            <AudioTab />
          ) : activeTab === "privacy" ? (
            <PrivacyTab />
          ) : activeTab === "savedValues" && platformCapabilities.nativeSettings ? (
            <TabColumn>
              <SecureValuesCard />
            </TabColumn>
          ) : (
            <GeneralTab />
          )}
        </Suspense>
      )}
    </col>
  );
}
