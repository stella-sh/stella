import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  type PublishedShare,
  type SavedCanvasShare,
  type SavedDriveDocumentShare,
  type ShareLink,
  type ShareVisibility,
} from "@stella/contracts/backend/shares";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { canvasShareBaseUrl } from "@/shared/lib/canvas-share";

export type PublishedCanvasShare = PublishedShare;
export type SharedCanvasLink = ShareLink;
export type CanvasLinkVisibility = ShareVisibility;

export type CanvasShareContextValue = {
  baseUrl: string | null;
  publish: (args: {
    html: string;
    title?: string;
  }) => Promise<PublishedCanvasShare>;
  revoke: (args: { slug: string }) => Promise<void>;
  /** Saves the link of the page `document` (`canvasShareDocument`). */
  save: (args: {
    document: string;
    html: string;
    title?: string;
    visibility?: ShareVisibility;
  }) => Promise<SavedCanvasShare>;
  saveDriveDocument: (args: {
    document: string;
    path: string;
    title?: string;
    visibility?: ShareVisibility;
  }) => Promise<SavedDriveDocumentShare>;
  /** A page's link changes only with the `document` it was saved for; a view's by its slug alone. */
  setVisibility: (args: {
    slug: string;
    visibility: ShareVisibility;
    document?: string;
  }) => Promise<SavedCanvasShare>;
  viewLink: (args: { slug: string }) => Promise<string>;
  /** Shares a Stella View (`<conversationId>/<slug>`) by link; it follows the view's newest version. */
  saveView: (args: {
    viewId: string;
    visibility?: ShareVisibility;
  }) => Promise<SavedCanvasShare>;
};

const CanvasShareContext = createContext<CanvasShareContextValue | null>(null);

const publish = (args: { html: string; title?: string }) =>
  backendClient.call("shares.publish", args);

const revoke = async ({ slug }: { slug: string }) => {
  await backendClient.call("shares.revoke", { slug });
};

const save: CanvasShareContextValue["save"] = (args) =>
  backendClient.call("shares.save", args);

const saveDriveDocument: CanvasShareContextValue["saveDriveDocument"] = (args) =>
  backendClient.call("shares.saveDriveDocument", args);

const setVisibility: CanvasShareContextValue["setVisibility"] = (args) =>
  backendClient.call("shares.setVisibility", args);

const viewLink = async ({ slug }: { slug: string }) =>
  (await backendClient.call("shares.viewLink", { slug })).url;

const saveView: CanvasShareContextValue["saveView"] = (args) =>
  backendClient.call("shares.saveView", args);

export function CanvasShareProvider({ children }: { children: ReactNode }) {
  const value = useMemo<CanvasShareContextValue>(
    () => ({
      baseUrl: canvasShareBaseUrl(),
      publish,
      revoke,
      save,
      saveDriveDocument,
      setVisibility,
      viewLink,
      saveView,
    }),
    [],
  );

  return (
    <CanvasShareContext.Provider value={value}>
      {children}
    </CanvasShareContext.Provider>
  );
}

export const useCanvasShare = (): CanvasShareContextValue | null =>
  useContext(CanvasShareContext);

export const useSharedCanvasLinks = () => useBackendView("shares.list", {});

/** The link saved for the page `document`, live; null when it has none. */
export const useDocumentLink = (document: string | null | undefined) =>
  useBackendView("shares.document", document ? { document } : "skip");

/** A Stella View's link (`<conversationId>/<slug>`), live; null when it has none. */
export const useViewLink = (viewId: string | null) =>
  useBackendView("shares.view", viewId ? { viewId } : "skip");
