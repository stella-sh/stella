import { createContext } from "react";

/** How far one attached item (a screenshot or file object from the composer's context) has uploaded; null while it isn't uploading. */
export type AttachmentProgress = { fraction: number; failed: boolean };

/** Given by a composer whose attachments upload as soon as they're attached (Messages); Stella's own chat gives none. */
export const AttachmentProgressContext = createContext<((item: object) => AttachmentProgress | null) | null>(null);
