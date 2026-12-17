import { createContext } from "react";
export type DisplayFileSource = {
  key: string;
  read: (path: string, maxBytes?: number) => Promise<{
    bytes: Uint8Array; mimeType: string; truncated?: boolean;
  }>;
  mediaUrl?: () => Promise<string>;
  peekMediaUrl?: () => string | null;
  publishedDocument?: string;
  drivePath?: string;
  /** The Drive version `drivePath` is read at, when known (the phone keeps pictures per version). */
  driveVersion?: string;
  driveOwner?: string;
};
export const DisplayFileSourceContext = createContext<DisplayFileSource | null>(null);
