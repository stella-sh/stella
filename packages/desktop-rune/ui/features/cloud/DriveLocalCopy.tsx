import { useEffect, useState, type ReactNode } from "react";

export type DriveLocalCopy = { path: string; state: "here" | "online-only" | "missing" };

const KEPT = 500;
// The last answer per Drive path, so a viewer opened again draws at once (it is checked again on every open).
const answers = new Map<string, DriveLocalCopy | null>();

const remember = (drivePath: string, answer: DriveLocalCopy | null) => {
  answers.delete(drivePath);
  answers.set(drivePath, answer);
  if (answers.size > KEPT) answers.delete(answers.keys().next().value!);
};

const localCopyApi = () => {
  const api = typeof window !== "undefined" ? window.desktop?.display?.driveLocalCopy : undefined;
  return typeof api === "function" ? api : null;
};

/** This computer's copy of an account Drive file (desktop only): where it is and whether all of it is here. */
export const lookUpDriveLocalCopy = async (drivePath: string, options?: { download?: boolean }): Promise<DriveLocalCopy | null> => {
  const api = localCopyApi();
  if (!api) return null;
  const answer = await (api as (path: string, opts?: { download?: boolean }) => Promise<DriveLocalCopy | null>)(drivePath, options).catch(() => null);
  remember(drivePath, answer);
  return answer;
};

/**
 * This computer's copy of an account Drive file, checked on every mount: null when there is none to look at (no
 * Drive path, or not the desktop), undefined while it is first looked up.
 */
export const useDriveLocalCopy = (drivePath: string | null): DriveLocalCopy | null | undefined => {
  const available = drivePath !== null && localCopyApi() !== null;
  const [answer, setAnswer] = useState<{ drivePath: string; copy: DriveLocalCopy | null } | null>(() =>
    drivePath !== null && answers.has(drivePath) ? { drivePath, copy: answers.get(drivePath) ?? null } : null,
  );
  useEffect(() => {
    if (!available || drivePath === null) return;
    let live = true;
    void lookUpDriveLocalCopy(drivePath).then((copy) => {
      if (!live) return;
      setAnswer((previous) =>
        previous?.drivePath === drivePath && previous.copy?.path === copy?.path && previous.copy?.state === copy?.state ? previous : { drivePath, copy },
      );
    });
    return () => {
      live = false;
    };
  }, [available, drivePath]);
  if (!available || drivePath === null) return null;
  if (answer?.drivePath === drivePath) return answer.copy;
  return answers.has(drivePath) ? (answers.get(drivePath) ?? null) : undefined;
};

/**
 * An account Drive file's viewer, drawn from this computer's Drive folder when the whole file is here (fast, and it
 * works offline) and from the cloud copy otherwise. `localAlways` draws from the folder even for a file kept online
 * only, for viewers that need a file on disk (the main process downloads it first).
 */
export function DriveLocalFirst({
  drivePath,
  local,
  cloud,
  localAlways = false,
}: {
  drivePath: string;
  local: (filePath: string) => ReactNode;
  cloud: (copy: DriveLocalCopy | null) => ReactNode;
  localAlways?: boolean;
}) {
  const copy = useDriveLocalCopy(drivePath);
  if (copy === undefined) return null;
  if (copy && (copy.state === "here" || localAlways)) return <>{local(copy.path)}</>;
  return <>{cloud(copy)}</>;
}