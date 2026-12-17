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
  /**
   * Whose Drive `drivePath` is in when it isn't this device's account's: a paired computer's chat.
   * Anything that reaches the Drive by path alone (the native canvas, Drive document sharing) would
   * find the account's file instead, so it goes through `read` for such a source.
   */
  driveOwner?: string;
};
export const DisplayFileSourceContext = createContext<DisplayFileSource | null>(null);
