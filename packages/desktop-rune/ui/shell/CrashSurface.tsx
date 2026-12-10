import { useLayoutEffect, useState } from "react";
import { Button, Icon, type IconData } from "../kit";
import { translateNow } from "@/shared/i18n";
import { discardViewState } from "@/platform/view-state/view-state";
import { font, fontSize, look, mix, useTokens, fixed } from "../theme";
import { removeLaunchSplash } from "./launch-splash";

type Props = { error: Error | null; componentStack: string | null; inApp?: boolean };

const APP_TRACKING = -0.15;

const DISCLOSURE_CLOSED: IconData = { name: "stella/DisclosureClosed", view: 10, body: '<path d="M1.5 0.8 9 5 1.5 9.2Z" fill="currentColor"/>' };
const DISCLOSURE_OPEN: IconData = { name: "stella/DisclosureOpen", view: 10, body: '<path d="M0.8 1.5 9.2 1.5 5 9Z" fill="currentColor"/>' };

const reload = () => {
  discardViewState();
  window.location.reload();
};

export function CrashSurface({ error, componentStack, inApp = false }: Props) {
  const t = useTokens();
  useLayoutEffect(() => removeLaunchSplash(), []);
  const c = t.c;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const inherited = (size: number, weight: number, lh: number) => ({ ...look(size, weight, { lh, em: 0 }), ...(inApp ? { tracking: APP_TRACKING } : {}) });
  const control = inApp ? 1.45 : 1.5;
  const detailSize = inApp ? fontSize.lg : 16;
  return (
    <col id="error-boundary" w="full" h="full" center fill={c.background}>
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert radial={{ center: [0.5, 0], radius: 700, stops: [[0, mix(c.primary, 8, "transparent")], [1, fixed.clear]] }} />
      <col maxW={480} px={24} py={48} align="center" enter={{ opacity: 0, y: 6, dur: 0.3 }}>
        <text {...look(fontSize["3xl"], 700, { em: -0.03, lh: 1.2, family: font.display })} color={c.textStrong} textAlign="center" mb={12}>{translateNow("shell.crash.title")}</text>
        <text {...inherited(fontSize.lg, 400, 1.5)} color={c.textWeak} textAlign="center" mb={32}>{translateNow("shell.crash.body")}</text>
        <Button id="error-boundary-reload" variant="primary" size="lg" onPress={reload}>
          {translateNow("shell.crash.reload")}
        </Button>
        <row mt={14} gap={4}>
          <Button id="error-boundary-open-logs" variant="ghost" size="sm" onPress={() => void window.desktop?.system?.openLogs?.()}>
            {translateNow("shell.crash.openLogs")}
          </Button>
          <Button id="error-boundary-export-logs" variant="ghost" size="sm" onPress={() => void window.desktop?.system?.exportLogs?.()}>
            {translateNow("shell.crash.exportLogs")}
          </Button>
        </row>
        {import.meta.env.DEV && error ? (
          <col w="full" align="center">
            <row id="error-boundary-details" role="button" h={Math.round(detailSize * control * 100) / 100} gap={4} align="center" onPress={() => setDetailsOpen((open) => !open)}>
              <Icon icon={detailsOpen ? DISCLOSURE_OPEN : DISCLOSURE_CLOSED} size={10} color={c.textStrong} />
              <text {...inherited(detailSize, 400, control)} color={c.textStrong}>{translateNow("shell.crash.details")}</text>
            </row>
            {detailsOpen ? (
              <text w="full" {...inherited(detailSize, 400, control)} family={font.mono} textAlign="center" color={c.textStrong} selectable>{`${error.name}: ${error.message}\n${componentStack ?? ""}`.trimEnd()}</text>
            ) : null}
          </col>
        ) : null}
      </col>
    </col>
  );
}
