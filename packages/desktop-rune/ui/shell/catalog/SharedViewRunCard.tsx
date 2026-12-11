import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle, showToast } from "@/kit";
import { translateNow, useT } from "@/shared/i18n";
import { declineSharedViewOffer, runSharedViewOffer, useSharedViewOffer } from "./shared-view-open";

/**
 * The card a View or App from a shared link waits behind: it names the link it came from, and nothing of it runs
 * (no source on disk, no listing, no capabilities) until the person presses Run.
 */
export function SharedViewRunCard() {
  const t = useT();
  const offer = useSharedViewOffer();
  const site = offer?.from || "stellashare.app";
  return (
    <Dialog
      id="shared-view-run"
      open={offer !== null}
      onOpenChange={(next) => {
        if (!next && offer) declineSharedViewOffer(offer);
      }}
      fit
    >
      <DialogHeader>
        <DialogTitle>{offer ? t("app.apps.sharedRun.title", { title: offer.title }) : ""}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{offer ? t(offer.kind === "app" ? "app.apps.sharedRun.bodyApp" : "app.apps.sharedRun.bodyView", { site }) : ""}</DialogDescription>
      <row w="full" justify="end" gap={8} px={24} pb={20}>
        <Button id="shared-view-run-cancel" size="lg" onPress={() => offer && declineSharedViewOffer(offer)}>
          {t("common.cancel")}
        </Button>
        <Button
          id="shared-view-run-run"
          variant="primary"
          size="lg"
          onPress={() => {
            if (!offer) return;
            void runSharedViewOffer(offer).then((ran) => {
              if (!ran) showToast({ title: translateNow("app.apps.sharedRun.failed", { title: offer.title }), variant: "error" });
            });
          }}
        >
          {t("app.apps.sharedRun.run")}
        </Button>
      </row>
    </Dialog>
  );
}