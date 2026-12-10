import { useState } from "react";
import { useT } from "@/shared/i18n";
import { font, look, useTokens, fontSize, radius, fixed } from "../theme";
import { useLaunchSplashPhase } from "./launch-splash";
import { LAUNCH_COLORS, launchMark } from "./launch-mark";

const BUTTON = {
  light: { border: fixed.shade(0.18), fill: fixed.shade(0.04), hover: fixed.shade(0.08) },
  dark: { border: fixed.light(0.18), fill: fixed.light(0.06), hover: fixed.light(0.12) },
};

const systemDark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;

export function LaunchSplash() {
  const t = useTokens();
  const tr = useT();
  const phase = useLaunchSplashPhase();
  const [restarting, setRestarting] = useState(false);
  if (phase === "gone") return null;
  const c = t.dark ? LAUNCH_COLORS.dark : LAUNCH_COLORS.light;
  const button = systemDark() ? BUTTON.dark : BUTTON.light;
  const hint = look(fontSize.base, 400, { em: -0.03, family: font.sans });
  return (
    <col
      id="stella-launch"
      fixed
      absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
      center
      fill={c.bg}
      opacity={phase === "exiting" ? 0 : 1}
      motion={{ dur: 0.22 }}
      inert={phase !== "rescue"}
      label="Stella"
    >
      {launchMark(
        c.fg,
        <col mt={28} align="center" gap={10} opacity={phase === "rescue" ? 1 : 0} motion={{ dur: 0.26 }}>
          <text {...hint} color={c.fg} opacity={0.6}>{tr("shell.launch.slow")}</text>
          <row gap={8}>
            <box
              id="stella-launch-restart"
              role="button"
              px={14}
              h={32}
              radius={radius.full}
              center
              border={button.border}
              fill={button.fill}
              hover={button.hover}
              opacity={restarting ? 0.5 : 1}
              onPress={restarting ? undefined : () => {
                setRestarting(true);
                window.desktop?.ui.relaunch?.();
              }}
            >
              <text {...look(fontSize.base, 500, { em: -0.03, family: font.sans })} color={c.fg}>{tr("shell.launch.restart")}</text>
            </box>
          </row>
        </col>,
      )}
    </col>
  );
}
