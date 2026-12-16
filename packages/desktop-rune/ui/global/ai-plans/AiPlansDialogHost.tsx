import { memo } from "react";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { aiPlansDialog, useAiPlansDialogOpen } from "./ai-plans-dialog-store";

const AiPlansDialog = lazyScreen(() => import("./AiPlansDialog"), (module) => module.AiPlansDialog);

export const preloadAiPlans = () => void AiPlansDialog.preload();

export const AiPlansDialogHost = memo(function AiPlansDialogHost() {
  const open = useAiPlansDialogOpen();
  const ready = useLazyReady(open, AiPlansDialog);
  return open && ready ? <AiPlansDialog onOpenChange={aiPlansDialog.setOpen} /> : null;
});
