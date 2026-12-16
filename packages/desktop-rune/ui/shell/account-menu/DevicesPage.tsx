import { useT } from "@/shared/i18n";
import { MenuPageHeader } from "./parts";

/** Where Stella works, shown beside "Devices" in the account menu. */
export const useWorkplaceLabel = (): string | undefined => useT()("shell.executionTarget.thisComputer");

export function DevicesPage({ onBack }: { onBack: () => void; onClose: () => void }) {
  return <MenuPageHeader title="Devices" onBack={onBack} />;
}
