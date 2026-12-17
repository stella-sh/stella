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
  driveOwner?: string;
};
export const DisplayFileSourceContext = createContext<DisplayFileSource | null>(null);

/** A Drive file that can't be read because this computer can't reach Stella Drive; its message is for the person. */
export class DriveConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriveConnectionError";
  }
}
