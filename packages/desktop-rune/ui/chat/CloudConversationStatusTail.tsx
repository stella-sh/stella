import type { CloudConversationView } from "@/features/cloud/use-conversation";
import { Icons, Notice } from "../kit";

const TAIL_MAX_W = 672;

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
