import { memo } from "react";
import { useT } from "@/shared/i18n";
import { Dialog, DialogCloseButton } from "@/kit";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { useWhatsNewOpen, whatsNewDialog } from "@/features/whats-new/whats-new-store";

const ReleaseHistory = lazyScreen(() => import("./ReleaseHistory"), (module) => module.ReleaseHistory);

/** desktop-ui's `WhatsNewDialogHost`: the release history (a rail of days, the chosen day's releases together). */
export const WhatsNewDialogHost = memo(function WhatsNewDialogHost() {
  const t = useT();
  const open = useWhatsNewOpen();
  const ready = useLazyReady(open, ReleaseHistory);
  if (!open || !ready) return null;
  return (
    <Dialog id="whats-new-dialog" open size="page" label={t("shell.whatsNew.title")} onOpenChange={(next) => whatsNewDialog.setOpen(next)}>
      <col w="full" h="full" grow={1} minH={0} align="stretch">
        <box absolute={{ top: 14, right: 14 }} raise>
          <DialogCloseButton id="whats-new-close" onPress={() => whatsNewDialog.setOpen(false)} />
        </box>
        <ReleaseHistory />
      </col>
    </Dialog>
  );
});
