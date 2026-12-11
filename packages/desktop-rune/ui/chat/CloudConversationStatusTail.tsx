import type { CloudConversationView } from "@/features/cloud/use-conversation";
import { Icons, Notice } from "../kit";

const TAIL_MAX_W = 672;

/**
 * desktop-ui's `CloudConversationStatusTail` (inside `use-cloud-chat-bridge`): the notice under the
 * timeline when the chat can't connect and won't on its own (where the history ends is shown at its
 * top, by ChatTimeline). A dropped connection says nothing: it comes back by itself and what it
 * missed lands as a reply does, so a card there would only linger and then pull the list as it went.
 */
export function CloudConversationStatusTail({
  status,
  statusMessage,
  statusRetryable,
  retryConnection,
}: {
  status: CloudConversationView["state"]["status"];
  statusMessage: CloudConversationView["state"]["statusMessage"];
  statusRetryable: CloudConversationView["state"]["statusRetryable"];
  retryConnection: CloudConversationView["retryConnection"];
}) {
  if (status !== "blocked") return null;
  return (
    <col w="full" maxW={TAIL_MAX_W} selfAlign="center" mt={4}>
      <Notice id="cloud-conversation-status" icon={Icons.stella.AlertCircle} size="sm" actions={statusRetryable ? [{ id: "cloud-conversation-retry", label: "Retry", onPress: retryConnection }] : undefined}>
        {statusMessage ?? "Can't reach Stella's cloud."}
      </Notice>
    </col>
  );
}
