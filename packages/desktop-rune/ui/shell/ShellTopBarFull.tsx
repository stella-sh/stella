import { useLook } from "../looks/seams";
import { memo } from "react";
import { getPlatform } from "@/platform/desktop/platform";
import { platformCapabilities } from "@/platform/capabilities";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { NotificationBell } from "../features/notifications/NotificationBell";
import { SHELL_TOPBAR_HEIGHT } from "./metrics";
import { ShellTopBarUpdatePill } from "./ShellTopBarUpdatePill";
import { GlobalModelsControl } from "./GlobalModelsControl";
import { ShellTopBarAccount } from "./sidebar/ShellTopBarAccount";
import { SettingsMenuButton } from "./SettingsMenuButton";
import { WindowControls } from "./WindowControls";
import { TopBarCapsule } from "./topbar/capsule";
import { TopBarScheduleControl } from "./topbar/TopBarUtilityControls";
import { ShellTopBarStellaBubble } from "./topbar/ShellTopBarStellaBubble";
import { layer } from "../theme";

const HAS_WINDOW_CONTROLS = !platformCapabilities.website;
// One liquid-glass pill per side; inside, every control is a plain 28px icon button with a 16px line glyph (AI adds its
// word), the window menu included, sitting flush with 6px pill ends, so glyphs land 12px apart and 12px from each pill's edge on both sides. The
// Stella bubble in the centre carries Stella's own switches.
const PILL_PAD = 6;

const TopBarLeftControls = memo(function TopBarLeftControls({ isMac }: { isMac: boolean }) {
  const win = isMac && HAS_WINDOW_CONTROLS;
  return (
    <row gap={8} align="center" h="full">
      <TopBarCapsule variant="start" px={PILL_PAD}>
        {win ? <WindowControls align="start" bare /> : null}
        <NotificationBell align="start" />
        <TopBarScheduleControl align="start" />
        <ShellTopBarUpdatePill />
      </TopBarCapsule>
    </row>
  );
});

/** Signed in: the person glyph. Signed out: Sign in, then settings. */
function AccountControls({ onSignIn }: { onSignIn?: () => void }) {
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  if (!hasConnectedAccount && isLoading) return null;
  return (
    <>
      <ShellTopBarAccount iconOnly onSignIn={onSignIn} />
      {!hasConnectedAccount ? <SettingsMenuButton /> : null}
    </>
  );
}

const TopBarRightControls = memo(function TopBarRightControls({ isMac, onSignIn }: { isMac: boolean; onSignIn?: () => void }) {
  const win = !isMac && HAS_WINDOW_CONTROLS;
  return (
    <row gap={8} align="center" h="full">
      <TopBarCapsule variant="end" px={PILL_PAD}>
        <GlobalModelsControl placement="topbar" look="word" />
        <AccountControls onSignIn={onSignIn} />
        {win ? <WindowControls align="end" bare /> : null}
      </TopBarCapsule>
    </row>
  );
});

const ArrangedTopBar = memo(function ArrangedTopBar({
  isMac,
  onSignIn,
}: {
  isMac: boolean;
  onSignIn?: () => void;
}) {
  const layout = useLook()?.layout;
  const arrange = layout?.topBar;
  const { hasConnectedAccount, isLoading: sessionIsLoading } = useAuthSessionState();
  if (!arrange) return null;
  const frame = layout?.topBarFrame ?? { absolute: { left: 0, top: 0, right: 0 }, h: SHELL_TOPBAR_HEIGHT, windowDrag: true };
  return (
    <row id="shell-topbar-full" raise={layer.chrome} {...frame}>
      {arrange({
        start: <TopBarLeftControls isMac={isMac} />,
        center: <ShellTopBarStellaBubble />,
        end: <TopBarRightControls isMac={isMac} onSignIn={onSignIn} />,
        controls: {
          notifications: <NotificationBell align="start" />,
          schedule: <TopBarScheduleControl align="start" />,
          update: <ShellTopBarUpdatePill />,
          stella: <ShellTopBarStellaBubble />,
          models: <GlobalModelsControl placement="topbar" />,
          account: <ShellTopBarAccount onSignIn={onSignIn} />,
          settings: !hasConnectedAccount && !sessionIsLoading ? <SettingsMenuButton /> : null,
          window: HAS_WINDOW_CONTROLS ? <WindowControls align={isMac ? "start" : "end"} /> : null,
        },
      })}
    </row>
  );
});

export const ShellTopBarFull = memo(function ShellTopBarFull({ onSignIn }: { onSignIn?: () => void }) {
  const platform = getPlatform();
  const isMac = platform === "darwin";
  const arrange = useLook()?.layout?.topBar;

  if (arrange) {
    return <ArrangedTopBar isMac={isMac} onSignIn={onSignIn} />;
  }

  return (
    <row
      id="shell-topbar-full"
      absolute={{ left: 0, top: 0, right: 0 }}
      h={SHELL_TOPBAR_HEIGHT}
      align="center"
      justify="between"
      raise={layer.chrome}
      windowDrag
    >
      {/* The sides split the room equally but never below their controls: in a narrow window the
          Stella bubble moves off-centre instead of a side running over it. */}
      <row id="shell-topbar-full-left" grow={1} basis={0} h="full" align="center" justify="start" pl={16} pr={8} windowDrag>
        <TopBarLeftControls isMac={isMac} />
      </row>
      <row id="shell-topbar-full-center" h="full" align="center" justify="center" shrink={false} windowDrag>
        <ShellTopBarStellaBubble />
      </row>
      <row id="shell-topbar-full-right" grow={1} basis={0} h="full" align="center" justify="end" pl={8} pr={16} windowDrag>
        <TopBarRightControls isMac={isMac} onSignIn={onSignIn} />
      </row>
    </row>
  );
});
