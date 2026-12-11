import { memo, type ComponentType, type ReactNode } from "react";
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

/** A section that doesn't scroll under the glass top bar starts below it. */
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

/** Each sidebar section defers mounting until first opened, then stays retained on the stage. */
export const SidebarSectionBody = memo(function SidebarSectionBody() {
  const tabs = useSidebarOpenTabs();
  const activeTabId = useSidebarActiveTabId();
  const activeSection = useActiveSidebarSection();
  return (
    <>
      <FileSidebarTabExistenceReconciler />
      {tabs.map((tab) => {
        const Body = PER_ITEM_BODIES[tab.kind];
        if (!Body || isDocumentTab(tab)) return null;
        const active = tab.id === activeTabId;
        return (
          <RetainedSurface key={tab.id} id={`sidebar-section-${tab.id}`} active={active} layered>
            <BelowGlass>
              <Body location={tab.location} active={active} />
            </BelowGlass>
          </RetainedSurface>
        );
      })}
      <RetainedSurface id="sidebar-section-apps" active={activeSection === "apps"} layered>
        <DeferredDisplayContent render={renderAppsSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-browser" active={activeSection === "browser"} layered>
        <DeferredDisplayContent render={renderBrowserSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-updates" active={activeSection === "updates"} layered>
        <DeferredDisplayContent render={renderUpdatesSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-email" active={activeSection === "email"} layered>
        <DeferredDisplayContent
          render={() => (
            <BelowGlass>
              <EmailSection active={activeSection === "email"} />
            </BelowGlass>
          )}
        />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-music" active={activeSection === "music"} layered>
        <DeferredDisplayContent
          render={() => (
            <BelowGlass>
              <MusicSection active={activeSection === "music"} />
            </BelowGlass>
          )}
        />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-meetings" active={activeSection === "meetings"} layered>
        <DeferredDisplayContent render={renderMeetingsSection} />
      </RetainedSurface>
      <RetainedSurface id="sidebar-section-schedule" active={activeSection === "schedule"} layered>
        <DeferredDisplayContent render={() => <ScheduleSection active={activeSection === "schedule"} />} />
      </RetainedSurface>
    </>
  );
});
