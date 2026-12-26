/**
 * What this computer keeps of one Stella Drive path (a folder's path ends in "/"). kept: stays downloaded whatever its
 * use, by its own choice or because it is in a kept folder (keptBy, that folder's path ending in "/"). local: a file's
 * bytes are on this computer, or every file in a folder is; null when nothing synced here is at that path yet.
 */
export type DriveKeepState = { path: string; kept: boolean; keptBy: string | null; local: boolean | null };

/**
 * onDemand false: every Drive file stays on this computer, so keeping one changes nothing. pending: the Drive sync here
 * isn't answering yet (the runtime is still starting or waking), so nothing is known yet; ask again shortly.
 */
export type DriveKeepSnapshot = { onDemand: boolean; states: DriveKeepState[]; pending?: true };

/**
 * After another account signed in on this computer. waiting: the Drive isn't open yet, as something from before is still
 * finishing. setAside: files that appeared meanwhile and can't be told apart, each with the folder they are kept in. Without one
 * they go back to the account they came from by themselves.
 */
export type DriveNotices = { waiting: boolean; setAside: Array<{ at: number; folder?: string }> };
