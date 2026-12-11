import { lazy, memo, Suspense } from "react";
import {
  feedbackDialog,
  useFeedbackDialogOpen,
} from "@/shell/sidebar-sections/feedback-dialog-store";

const FeedbackDialog = lazy(() =>
  import("@/global/feedback/FeedbackDialog").then((module) => ({
    default: module.FeedbackDialog,
  })),
);

export const FeedbackDialogHost = memo(function FeedbackDialogHost() {
  const open = useFeedbackDialogOpen();

  if (!open) return null;

  return (
    <Suspense fallback={null}>
      <FeedbackDialog
        open
        onOpenChange={(next) => feedbackDialog.setOpen(next)}
      />
    </Suspense>
  );
});
