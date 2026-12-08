import { useEffect, useMemo, useState } from "react";
import { viewIndexId } from "@stella/contracts/backend/view-index";
import { viewIdentityFromPath } from "@stella/views/paths";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { Icon, Icons } from "../kit";
import { fontSize, look, useTokens } from "../theme";
import { useIndexedView } from "../apps/view-kind";
import { helperAwayMessage, helperComputerName } from "./remote-helper";

const NOTE = look(fontSize.sm, 400, { lh: 1.45 });

/**
 * For an App whose helper runs on another of the person's computers that is off right now: "Needs <computer>.
 * Turn it on to use this App." Null everywhere else (an App without a helper, the computer that runs it, or
 * while that computer is on).
 */
export function useHelperAway(filePath: string): string | null {
  const id = useMemo(() => {
    const named = viewIdentityFromPath(filePath);
    return named ? viewIndexId(named.conversationId, named.slug) : null;
  }, [filePath]);
  const deviceId = useIndexedView(id)?.helperDeviceId ?? null;
  const [own, setOwn] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void getDeviceIdOrNull().then(
      (value) => live && setOwn(value),
      () => live && setOwn(null),
    );
    return () => {
      live = false;
    };
  }, []);
  const elsewhere = Boolean(deviceId) && own !== undefined && deviceId !== own;
  const devices = useBackendValue("devices.list", elsewhere ? {} : "skip");
  if (!elsewhere) return null;
  const device = devices?.devices.find((candidate) => candidate.deviceId === deviceId);
  return device && !device.online ? helperAwayMessage(helperComputerName(device.label)) : null;
}

/** A quiet line over an App whose helper's computer is off. */
export function ViewHelperAwayNote({ id, message, px = 12 }: { id: string; message: string; px?: number }) {
  const tk = useTokens();
  return (
    <row id={id} role="status" shrink={false} w="full" align="center" gap={8} px={px} py={6}>
      <Icon icon={Icons.stella.AlertCircle} size={14} color={tk.c.textMuted} />
      <text {...NOTE} color={tk.c.textWeak} grow={1} minW={0} maxLines={2} truncate>
        {message}
      </text>
    </row>
  );
}