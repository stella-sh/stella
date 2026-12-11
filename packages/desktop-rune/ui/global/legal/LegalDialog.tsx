import { Dialog, DialogBody, DialogCloseButton } from "../../kit";
import { useLegalDialog } from "./legal-dialog.styles";
import {
  TERMS_OF_SERVICE,
  PRIVACY_POLICY,
  type LegalDocument,
} from "@stella/contracts/legal-text";
import { useT } from "@/shared/i18n";

const CONTENT: Record<LegalDocument, string> = {
  terms: TERMS_OF_SERVICE,
  privacy: PRIVACY_POLICY,
};

const TITLE_KEYS: Record<LegalDocument, string> = {
  terms: "global.legal.terms.title",
  privacy: "global.legal.privacy.title",
};

const SUBTITLE_KEYS: Record<LegalDocument, string> = {
  terms: "global.legal.terms.subtitle",
  privacy: "global.legal.privacy.subtitle",
};

type LegalDialogProps = {
  document: LegalDocument | null;
  onOpenChange: (open: boolean) => void;
};

export const LegalDialog = ({ document, onOpenChange }: LegalDialogProps) => {
  const s = useLegalDialog();
  const t = useT();
  const title = document ? t(TITLE_KEYS[document]) : "";
  const subtitle = document ? t(SUBTITLE_KEYS[document]) : "";
  return (
    <Dialog id="legal-dialog" open={document !== null} onOpenChange={onOpenChange} size="lg" label={title}>
        <row {...s.legalDialogClose}>
          <DialogCloseButton />
        </row>
        <DialogBody><col w="full" {...s.legalDialogBody}>
          <col {...s.legalDialogHeader}>
            <text w="full" textAlign="center" {...s.legalDialogTitle}>{title}</text>
            {subtitle ? <text w="full" textAlign="center" {...s.legalDialogSub}>{subtitle}</text> : null}
          </col>
          <col w="full" {...s.legalDialogScroll} scrollFade={{ top: { size: 18, linear: true }, bottom: { size: 18, linear: true } }}>
            <text {...s.legalDialogText}>
              {document ? CONTENT[document] : ""}
            </text>
          </col>
        </col></DialogBody>
    </Dialog>
  );
};
