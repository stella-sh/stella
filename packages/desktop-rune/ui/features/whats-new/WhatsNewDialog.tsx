import { memo } from "react";
import { useI18n } from "@/shared/i18n";
import { persistViewStateForRestore } from "@/platform/view-state/view-state";
import { Dialog, DialogCloseButton } from "@/kit";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { useWhatsNewOpen, whatsNewDialog } from "@/features/whats-new/whats-new-store";

const ReleaseHistory = lazyScreen(() => import("./ReleaseHistory"), (module) => module.ReleaseHistory);

export const WhatsNewDialogHost = memo(function WhatsNewDialogHost() {
  const { t, isRTL } = useI18n();
  const open = useWhatsNewOpen();
  const ready = useLazyReady(open, ReleaseHistory);
  if (!open || !ready) return null;
  return (
    <Dialog id="whats-new-dialog" open size="page" prepareModalRestore={persistViewStateForRestore} label={t("shell.whatsNew.title")} onOpenChange={(next) => whatsNewDialog.setOpen(next)}>
      <col w="full" h="full" grow={1} minH={0} align="stretch">
        <box absolute={isRTL ? { top: 14, left: 14 } : { top: 14, right: 14 }} raise>
          <DialogCloseButton id="whats-new-close" onPress={() => whatsNewDialog.setOpen(false)} />
        </box>
        <ReleaseHistory />
      </col>
    </Dialog>
  );
});
