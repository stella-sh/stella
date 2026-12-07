import { memo, useCallback, type ComponentType, type ReactNode } from "react";
import { isDocumentTab, useActiveSidebarSection, useSidebarActiveTabId, useSidebarOpenTabs } from "@/features/workspace-display/sidebar-sections";
import { FileSidebarTabExistenceReconciler } from "@/shell/sidebar-sections/FileSidebarTabExistenceReconciler";
import { RetainedSurface } from "../../kit";
import { DeferredDisplayContent } from "./DeferredDisplayContent";
import { AppsSection } from "./AppsSection";
import { BrowserSection } from "./BrowserSection";
import { UpdatesSection } from "./UpdatesSection";
import { EmailSection } from "./EmailSection";
import { MusicSection } from "./MusicSection";
import { ScheduleSection } from "./ScheduleSection";
import { MeetingsSection } from "./MeetingsSection";
import { FilesSection } from "./FilesSection";
import { CloudBrowserTakeoverSection } from "./CloudBrowserTakeoverSection";
import { TopInsetContext, useTopInset } from "../top-inset";

type Located = ComponentType<{ location: string | null; active: boolean }>;

const PER_ITEM_BODIES: Record<string, Located> = { files: FilesSection, takeover: CloudBrowserTakeoverSection };

function BelowGlass({ children }: { children: ReactNode }) {
  const inset = useTopInset();
  return (
    <col grow={1} minH={0} w="full" pt={inset}>
      <TopInsetContext.Provider value={0}>{children}</TopInsetContext.Provider>
    </col>
  );
}

const renderAppsSection = () => <AppsSection />;
const renderBrowserSection = () => (
  <BelowGlass>
    <BrowserSection />
  </BelowGlass>
);
const renderUpdatesSection = () => <UpdatesSection />;
const renderMeetingsSection = () => <MeetingsSection />;

export const SidebarSectionBody = memo(function SidebarSectionBody() {
  const tabs = useSidebarOpenTabs();
  const activeTabId = useSidebarActiveTabId();
  const activeSection = useActiveSidebarSection();
  const emailActive = activeSection === "email";
  const musicActive = activeSection === "music";
  const scheduleActive = activeSection === "schedule";
  const renderEmailSection = useCallback(
    () => (
      <BelowGlass>
        <EmailSection active={emailActive} />
      </BelowGlass>
    ),
    [emailActive],
  );
  const renderMusicSection = useCallback(
    () => (
      <BelowGlass>
        <MusicSection active={musicActive} />
      </BelowGlass>
    ),
    [musicActive],
  );
  const renderScheduleSection = useCallback(() => <ScheduleSection active={scheduleActive} />, [scheduleActive]);
  return (
    <>
      <FileSidebarTabExistenceReconciler />
      {tabs.map((tab) => {
        const Body = PER_ITEM_BODIES[tab.kind];
        if (!Body || isDocumentTab(tab)) return null;
        const active = tab.id === activeTabId;
        return (
          <RetainedSurface key={tab.id} id={`sidebar-section-${tab.id}`} active={active} layered freeze={tab.kind === "files"}>
            <BelowGlass>
              <Body location={tab.location} active={active} />
            </BelowGlass>
          </RetainedSurface>
        );
      })}
      <RetainedSurface id="sidebar-section-apps" active={activeSection === "apps"} layered freeze>
        <DeferredDisplayContent render={renderAppsSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-browser" active={activeSection === "browser"} layered>
        <DeferredDisplayContent render={renderBrowserSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-updates" active={activeSection === "updates"} layered freeze>
        <DeferredDisplayContent render={renderUpdatesSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-email" active={emailActive} layered freeze>
        <DeferredDisplayContent render={renderEmailSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-music" active={musicActive} layered>
        <DeferredDisplayContent render={renderMusicSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-meetings" active={activeSection === "meetings"} layered>
        <DeferredDisplayContent render={renderMeetingsSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-schedule" active={scheduleActive} layered freeze>
        <DeferredDisplayContent render={renderScheduleSection} />
      </RetainedSurface>
    </>
  );
});
