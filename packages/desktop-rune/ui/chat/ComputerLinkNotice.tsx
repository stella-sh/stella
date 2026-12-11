import { useNavigate } from "../app/route-store";
import { useT } from "@/shared/i18n";
import { useHeldRemoteSend } from "@/features/cloud/use-remote-away";
import { withdrawHeldRemoteSends } from "@/features/cloud/conversation-outbox";
import { useChatComputer } from "../global/devices/use-devices";
import { Icons, Notice, type NoticeAction } from "../kit";
import { radius, useTokens } from "../theme";
import { useState } from "react";
import { ComputerMemoryDialog } from "./ComputerMemoryDialog";
import { floatingCard } from "./surfaces";

/** Above the composer of another computer's chat: whose chat this is, and that it waits while that computer is away. */
export function ComputerLinkNotice({ conversationId }: { conversationId: string | null }) {
  const t = useT();
  const tokens = useTokens();
  const navigate = useNavigate();
  const computer = useChatComputer(conversationId);
  const held = useHeldRemoteSend(conversationId);
  const [memoryOpen, setMemoryOpen] = useState(false);
  if (!computer) return null;

  const state = computer.link.state;
  const update = state === "online" ? computer.update : undefined;
  const away = state !== "online" || Boolean(update);
  const gone = state === "revoked" || state === "not_paired";
  const text = gone
    ? t("devices.chat.unpaired", { name: computer.name })
    : update
      ? t(update === "computer" ? "devices.chat.updateComputer" : "devices.chat.updateDevice", { name: computer.name })
      : away
      ? held
        ? t("devices.chat.held", { name: computer.name })
        : state === "offline"
          ? t("devices.chat.offline", { name: computer.name })
          : t("devices.chat.connecting", { name: computer.name })
      : t("devices.computerChat", { name: computer.name });
  // Legible glass, so the chat scrolling behind never reads through.
  const glass = floatingCard(tokens);
  const actions: NoticeAction[] = [];
  if (!away && conversationId) actions.push({ id: "computer-link-memory", label: t("settings.memory.title"), onPress: () => setMemoryOpen(true) });
  if (away && held && conversationId) actions.push({ id: "computer-link-dont-send", label: t("devices.chat.dontSend"), onPress: () => withdrawHeldRemoteSends(conversationId) });
  actions.push({ id: "computer-link-back", label: t("devices.chat.back"), variant: "ghost", onPress: () => void navigate({ to: "/chat", search: {} }) });

  return (
    <row w="full" justify="center" px={48} mb={10}>
      <row w="full" maxW={800} py={6} pl={14} pr={8} radius={radius["2xl"]} fx={glass.fx} fill={glass.fill} border={glass.border} shadows={glass.shadows}>
        <Notice id="computer-link-notice" icon={Icons.stella.Monitor} size="sm" actions={actions}>
          {text}
        </Notice>
      </row>
      {memoryOpen && conversationId ? <ComputerMemoryDialog conversationId={conversationId} name={computer.name} onClose={() => setMemoryOpen(false)} /> : null}
    </row>
  );
}
