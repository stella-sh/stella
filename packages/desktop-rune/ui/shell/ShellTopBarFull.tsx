import { Surface, useLook } from "../looks/seams";
import { memo, type ReactNode } from "react";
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
import { MessagesTopIdentity, RAIL_W, SIDEBAR_W } from "../features/messages/MessagesSurface";
import { useMessagesNav, useMessagesPlacement } from "../features/messages/messages-nav";

/** Stella's mark; in placement C, who you are talking to beside it. */
const TopBarCentre = memo(function TopBarCentre() {
  const placement = useMessagesPlacement();
  const nav = useMessagesNav();
  if (placement === "C" && nav.open && nav.conversationId) return <MessagesTopIdentity stella={<ShellTopBarStellaBubble />} />;
  if (placement === "B") {
    return (
      <box x={(nav.sidebarCollapsed ? RAIL_W : SIDEBAR_W) / 2} motion={{ dur: 0.25, bounce: 0 }}>
        <ShellTopBarStellaBubble />
      </box>
    );
  }
  return <ShellTopBarStellaBubble />;
});
import { chromeGlass, GlassSheen } from "./glass";
import { layer, useTokens } from "../theme";
import type { BoxProps } from "../../host/rune-jsx/props";

const CAPSULE_H = 32;
const HAS_WINDOW_CONTROLS = !platformCapabilities.website;
const CAPSULE_PAD = 3;
// The end pill's two ghost Buttons sit ~30px apart glyph to glyph (14px padding each side + 2px gap); the start pill's
// 28px icon circles carry only 6px each, so its gap makes up the rest and the Bell–Clock spacing matches.
const START_CAPSULE_GAP = 14;

function Capsule({ children, variant, ...props }: BoxProps & { children: ReactNode; variant: "start" | "end" }) {
  const m = chromeGlass(useTokens()).controls;
  return (
    <Surface slot="topbar.capsule" as="row" variant={variant} h={CAPSULE_H} radius={CAPSULE_H / 2} align="center" windowDrag {...props} fx={m.fx} fill={m.fill} border={m.border} shadows={m.shadows}>
      <GlassSheen radius={CAPSULE_H / 2} />
      {children}
    </Surface>
  );
}

const TopBarLeftControls = memo(function TopBarLeftControls({ isMac }: { isMac: boolean }) {
  return (
    <row gap={8} align="center" h="full">
      {isMac && HAS_WINDOW_CONTROLS ? <WindowControls align="start" /> : null}
      <Capsule variant="start" px={CAPSULE_PAD} gap={START_CAPSULE_GAP}>
        <NotificationBell align="start" />
        <TopBarScheduleControl align="start" />
      </Capsule>
      <ShellTopBarUpdatePill />
    </row>
  );
});

const TopBarRightControls = memo(function TopBarRightControls({
  isMac,
  onSignIn,
}: {
  isMac: boolean;
  onSignIn?: () => void;
}) {
  const { hasConnectedAccount, isLoading: sessionIsLoading } = useAuthSessionState();
  return (
    <row gap={8} align="center" h="full">
      <Capsule variant="end" px={CAPSULE_PAD} gap={2}>
        <GlobalModelsControl placement="topbar" />
        <ShellTopBarAccount onSignIn={onSignIn} />
        {!hasConnectedAccount && !sessionIsLoading ? <SettingsMenuButton /> : null}
      </Capsule>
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
        <TopBarCentre />
      </row>
      <row id="shell-topbar-full-right" grow={1} basis={0} h="full" align="center" justify="end" pl={8} pr={16} windowDrag>
        <TopBarRightControls isMac={isMac} onSignIn={onSignIn} />
      </row>
    </row>
  );
});
