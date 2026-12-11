import { Icon, Icons } from "../kit";
import { useTokens } from "../theme";
import { useAppsText } from "./apps-text.styles";
import { useAppsSection } from "../global/shared/apps-section.styles";
import { usePrimitives } from "../global/shared/primitives.styles";
import { contextMenu } from "@/platform/context-menu";
import { translateNow } from "@/shared/i18n";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import type { CloudAppsState } from "@/features/cloud/use-cloud-apps";
import { useTopInset } from "../shell/top-inset";

export function CloudAppsLibrary({ state, heading = "Apps" }: { state: CloudAppsState; heading?: string }) {
  const s = useAppsSection();
  const sPrimitives = usePrimitives();
  const x = useAppsText();
  const ring = useTokens().c.ring;
  const inset = useTopInset();
  if (state.phase === "disabled") return null;
  if (state.phase === "loading") {
    return (
      <row {...s.cloudAppsLibraryStatus} mt={inset} role="status">
        <Icon icon={Icons.stella.LoaderCircle} size={15} spin={1} color={sPrimitives.stellaLoaderCircle.color as string} />
        <text {...x.status}>Loading apps…</text>
      </row>
    );
  }
  if (state.phase === "error") {
    return (
      <row w="full" {...s.cloudAppsLibraryStatus} mt={inset} role="alert">
        <text {...x.status} textAlign="center">{state.error}</text>
      </row>
    );
  }
  if (state.apps.length === 0) return null;

  return (
    <col w="full" {...s.cloudAppsLibrary} pt={(s.cloudAppsLibrary.pt ?? 0) + inset}>
      <row {...s.cloudAppsLibraryHeading}>
        <text {...x.heading} id="cloud-apps-title">{heading}</text>
        <text {...x.heading}>{String(state.apps.length)}</text>
      </row>
      <col {...s.appsSectionGrid} {...s.cloudAppsLibraryGrid}>
        {state.apps.map((app) => (
          <row {...s.appsSectionCard} key={app.appId} onContextMenu={contextMenu(() => [
              [
                {
                  label: translateNow("contextMenu.open"),
                  run: () => openCloudAppPanel(app),
                },
              ],
            ]) as unknown as (at: { x: number; y: number }) => void}>
            <row role="button" focusable focusRing={{ width: 2, offset: 2, color: ring }} {...s.appsSectionCardOpen} onPress={() => openCloudAppPanel(app)}>
              <Icon icon={Icons.stella.AppWindowMac} size={16} strokeWidth={1.7} color={s.appsSectionCardIcon.color as string} />
              <text {...x.cardLabel}>{app.title}</text>
            </row>
          </row>
        ))}
      </col>
    </col>
  );
}
