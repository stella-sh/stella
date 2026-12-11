import { minimizedTray } from "@/shell/dock/minimized-tray-store";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../kit";
import { useAppsText } from "./apps-text.styles";
import { useTokens } from "../theme";
import { useAppsSection } from "../global/shared/apps-section.styles";
import { useTopInset } from "../shell/top-inset";
import { BUILT_IN_APPS } from "./built-in-apps";
import { useCatalogLaunch } from "../shell/catalog/catalog-launch";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";

export function BuiltInApps() {
  const t = useT();
  const s = useAppsSection();
  const x = useAppsText();
  const ring = useTokens().c.ring;
  const inset = useTopInset();
  // The App this install came with from stella.sh (shell/catalog), beside the ones every Stella has.
  const catalog = useCatalogLaunch();
  return (
    <col id="apps-built-in" w="full" {...s.cloudAppsLibrary} pt={(s.cloudAppsLibrary.pt ?? 0) + inset}>
      <row {...s.cloudAppsLibraryHeading}>
        <text {...x.heading}>{t("app.apps.builtIn.heading")}</text>
      </row>
      <col {...s.appsSectionGrid} {...s.cloudAppsLibraryGrid}>
        {BUILT_IN_APPS.map((app) => (
          <row {...s.appsSectionCard} key={app.section}>
            <row id={`apps-built-in-${app.section}`} role="button" focusable focusRing={{ width: 2, offset: 2, color: ring }} {...s.appsSectionCardOpen} onPress={() => minimizedTray.openSection(app.section)}>
              <Icon icon={app.icon} size={16} strokeWidth={1.7} color={s.appsSectionCardIcon.color} />
              <text {...x.cardLabel}>{t(app.labelKey)}</text>
            </row>
          </row>
        ))}
        {catalog ? (
          <row {...s.appsSectionCard} key={`catalog-${catalog.id}`}>
            <row
              id={`apps-built-in-catalog-${catalog.id}`}
              role="button"
              focusable
              focusRing={{ width: 2, offset: 2, color: ring }}
              {...s.appsSectionCardOpen}
              onPress={() => openDisplayPayloadTab({ kind: "canvas-html", filePath: catalog.filePath, title: catalog.title, slug: catalog.id, createdAt: Date.now() })}
            >
              <Icon icon={Icons.stella.AppWindowMac} size={16} strokeWidth={1.7} color={s.appsSectionCardIcon.color} />
              <text {...x.cardLabel}>{catalog.title}</text>
            </row>
          </row>
        ) : null}
      </col>
    </col>
  );
}
