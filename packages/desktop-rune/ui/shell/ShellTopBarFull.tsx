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
import { TopBarScheduleControl } from "./topbar/TopBarUtilityControls";
import { ShellTopBarStellaBubble } from "./topbar/ShellTopBarStellaBubble";
import { TopBarCapsule } from "./topbar/capsule";
import { TopBarStellaOptions } from "./topbar/TopBarStellaOptions";
import { layer } from "../theme";

const HAS_WINDOW_CONTROLS = !platformCapabilities.website;
// Both pills share one rhythm: every item is 28px tall with a 16px glyph; icon circles carry 6px of inset and the worded
// items (Account, Sign in, AI) 6px of side padding, so items sit flush and glyphs land ~12px apart; 6px pill ends put
// every outer glyph or word 12px from the pill's edge.
const PILL_PAD = 6;

/** The start edge: one pill with the account (signed out: Sign in + settings) and the Stella mark, then the update offer. */
const TopBarLeftControls = memo(function TopBarLeftControls({ isMac, onSignIn }: { isMac: boolean; onSignIn?: () => void }) {
  const { hasConnectedAccount, isLoading: sessionIsLoading } = useAuthSessionState();
  const signedOut = !hasConnectedAccount && !sessionIsLoading;
  return (
    <row gap={8} align="center" h="full">
      {isMac && HAS_WINDOW_CONTROLS ? <WindowControls align="start" /> : null}
      {hasConnectedAccount || signedOut ? (
        <TopBarCapsule variant="start" px={PILL_PAD}>
          <ShellTopBarAccount align="start" pill onSignIn={onSignIn} />
          {signedOut ? <SettingsMenuButton align="start" /> : null}
          <TopBarStellaOptions />
        </TopBarCapsule>
      ) : null}
      <ShellTopBarUpdatePill />
    </row>
  );
});

/** The end edge: schedule, notifications and AI in one capsule, then (off macOS) the window menu. */
const TopBarRightControls = memo(function TopBarRightControls({ isMac }: { isMac: boolean }) {
  return (
    <row gap={8} align="center" h="full">
      <TopBarCapsule variant="end" px={PILL_PAD}>
        <TopBarScheduleControl align="end" />
        <NotificationBell align="end" />
        <GlobalModelsControl placement="topbar" look="word" />
      </TopBarCapsule>
      {!isMac && HAS_WINDOW_CONTROLS ? <WindowControls align="end" /> : null}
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
        start: <TopBarLeftControls isMac={isMac} onSignIn={onSignIn} />,
        center: <ShellTopBarStellaBubble />,
        end: <TopBarRightControls isMac={isMac} />,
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
        <TopBarLeftControls isMac={isMac} onSignIn={onSignIn} />
      </row>
      <row id="shell-topbar-full-center" h="full" align="center" justify="center" shrink={false} windowDrag>
        <ShellTopBarStellaBubble />
      </row>
      <row id="shell-topbar-full-right" grow={1} basis={0} h="full" align="center" justify="end" pl={8} pr={16} windowDrag>
        <TopBarRightControls isMac={isMac} />
      </row>
    </row>
  );
});
