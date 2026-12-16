import { CloudBoundary } from "@/features/cloud/CloudBoundary";
import { useT } from "@/shared/i18n";
import { Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle } from "../../kit";
import { SettingsTabContent } from "../../settings/parts";
import { ProviderAccountsCard } from "../cloud/ProviderAccountsCard";

export function AiPlansDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const t = useT();
  return (
    <Dialog id="ai-plans-dialog" open onOpenChange={onOpenChange} size="accounts" focusSelf label={t("settings.tabs.ai")}>
      <DialogHeader>
        <DialogTitle>{t("settings.tabs.ai")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <DialogBody>
        <col w="full" px={24} pt={8} pb={24}>
          <SettingsTabContent>
            <CloudBoundary>
              <ProviderAccountsCard />
            </CloudBoundary>
          </SettingsTabContent>
        </col>
      </DialogBody>
    </Dialog>
  );
}
