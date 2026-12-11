import { remoteConversations } from "@stella/contracts/remote-conversations";
import { serverNow } from "@stella/contracts/server-clock";
import { useEffect, useMemo, useState } from "react";
import type { EvidenceCard } from "@stella/contracts/chat-evidence";
import { driveLinkPath, driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { humanTitleFor } from "@stella/contracts/chat-evidence-naming";
import { isHtmlPagePath } from "@stella/contracts/page-preview";
import type { DriveFileVersion } from "@stella/contracts/drive-file-versions";
import {
  backendClient,
  readBackendAccountEpoch,
  readBackendAccountSubject,
  readLocalOwnerMode,
  subscribeBackendAccount,
} from "@/platform/backend/backend-client";
import { useDriveFileVersions } from "@/features/cloud/drive-file-versions";
import { deviceFilesCurrent, deviceFilesGeneration } from "@/features/workspace-display/device-files-generation";

const NO_PATHS: readonly string[] = [];
const EMPTY: readonly EvidenceCard[] = [];
const EMPTY_SHOWN: { key: string; cards: readonly EvidenceCard[] } = { key: "", cards: EMPTY };
const EMPTY_DRIVE_CARDS: DriveEvidenceCards = { cards: EMPTY, pending: NO_PATHS };

type Resolved = {
  versions: readonly (string | null)[];
  cards: readonly EvidenceCard[];
  expiresAt?: number;
};

const PREVIEW_URL_MARGIN_MS = 60_000;

const isFresh = (entry: Resolved): boolean =>
  entry.expiresAt === undefined || entry.expiresAt - PREVIEW_URL_MARGIN_MS > serverNow();

const hostRendersCards = (): boolean => Boolean(window.desktop?.chatEvidence?.driveCards);

const requestPagePreviews = async (drivePaths: readonly string[], drive: Pick<typeof backendClient, "call">): Promise<Resolved> => {
  const previews = await Promise.all(
    drivePaths.map((path) =>
      drive.call("drive.pagePreview", { path }).catch(() => null),
    ),
  );
  const cards = previews.flatMap((preview): EvidenceCard[] =>
    preview
      ? [
          {
            id: `page:${preview.path}:${preview.version}`,
            kind: "page",
            title: humanTitleFor(preview.path, "page"),
            sourcePaths: [driveLinkTarget(preview.path)],
            thumbnail: preview.url,
          },
        ]
      : [],
  );
  const expiries = previews.flatMap((preview) => (preview ? [preview.expiresAt] : []));
  return {
    versions: previews.map((preview) => preview?.version ?? null),
    cards: cards.length === 0 ? EMPTY : cards,
    ...(expiries.length > 0 ? { expiresAt: Math.min(...expiries) } : {}),
  };
};

const resolved = new Map<string, Resolved>();
const pending = new Map<string, Promise<Resolved | null>>();

subscribeBackendAccount(() => {
  resolved.clear();
  pending.clear();
});

const versionsMatch = (
  known: readonly DriveFileVersion[],
  shown: readonly (string | null)[],
): boolean =>
  known.every((version, index) => version === undefined || version === shown[index]);

/** Cards from a paired computer's chat read that computer's own Drive (its key leads with the chat). */
const OWNER_MARK = "\u0001";

/**
 * Whose Drive a card's file is in, for the host's card cache: a paired computer's, the signed-in
 * account's, or this computer's own store. Null when none can be named; a host may then keep nothing.
 */
const driveScopeFor = (owner: string | null): string | null => {
  if (owner) return `computer:${owner}`;
  const subject = readBackendAccountSubject();
  if (subject) return `account:${subject}`;
  return readLocalOwnerMode() ? "local-owner" : null;
};

const requestCards = (key: string): Promise<Resolved | null> => {
  const existing = pending.get(key);
  if (existing) return existing;
  const owned = key.startsWith(OWNER_MARK) ? key.slice(1).split(OWNER_MARK) : null;
  const owner = owned ? owned[0]! : null;
  const drivePaths = (owned ? owned[1]! : key).split("\n");
  // A paired computer's file comes only from that computer: while it can't be reached there are no
  // cards, never the account Drive's file at the same path.
  const drive = owner ? (remoteConversations()?.drive?.(owner) ?? null) : backendClient;
  if (!drive) return Promise.resolve(null);
  const bridge = window.desktop?.chatEvidence;
  const epoch = readBackendAccountEpoch();
  // Taken before the first lookup: links that answer after the account has left this device (a
  // phone's sign-out or account switch) make no cards, and the host makes none for them either.
  const generation = deviceFilesGeneration();
  const stillThisAccount = () => epoch === readBackendAccountEpoch() && deviceFilesCurrent(generation);
  const scope = driveScopeFor(owner);
  const work = (async (): Promise<Resolved | null> => {
    if (!bridge?.driveCards) {
      const next = await requestPagePreviews(drivePaths, drive);
      if (!stillThisAccount()) return null;
      resolved.set(key, next);
      return next;
    }
    const located = await Promise.all(
      drivePaths.map((path) =>
        drive.call("drive.fileUrl", { path }).catch(() => null),
      ),
    );
    if (!stillThisAccount()) return null;
    const files = located.flatMap((file) =>
      file
        ? [
            {
              drivePath: file.path,
              url: file.url,
              sizeBytes: file.sizeBytes,
              contentType: file.contentType,
              version: file.version,
              ...(scope ? { scope } : {}),
              ...(owner ? { owner } : {}),
            },
          ]
        : [],
    );
    const next: Resolved = {
      versions: located.map((file) => file?.version ?? null),
      cards: files.length === 0 ? EMPTY : await bridge.driveCards(files, { generation }),
    };
    if (!stillThisAccount()) return null;
    resolved.set(key, next);
    return next;
  })()
    .catch(() => null)
    .finally(() => {
      pending.delete(key);
    });
  pending.set(key, work);
  return work;
};

const loadCards = async (
  key: string,
  versions: readonly DriveFileVersion[],
): Promise<Resolved | null> => {
  const inFlight = pending.get(key);
  if (inFlight) {
    const settled = await inFlight;
    if (settled && isFresh(settled) && versionsMatch(versions, settled.versions)) return settled;
  }
  return await requestCards(key);
};

export const evidenceCardDrivePath = (card: EvidenceCard): string | null =>
  card.sourcePaths[0] ? driveLinkPath(card.sourcePaths[0]) : null;

/** A reply's Drive cards, and the files whose cards are still being read (each shown as its card's place). */
export type DriveEvidenceCards = { cards: readonly EvidenceCard[]; pending: readonly string[] };

export const useDriveEvidenceCards = (
  requestedPaths: readonly string[],
  /** The paired computer's chat these links are in: its own Drive has them. */
  owner?: string | null,
): DriveEvidenceCards => {
  const drivePaths =
    requestedPaths.length === 0
      ? NO_PATHS
      : hostRendersCards()
        ? requestedPaths
        : requestedPaths.filter((path) => isHtmlPagePath(path));
  const joined = drivePaths.length === 0 ? "" : drivePaths.join("\n");
  const key = owner && joined ? `${OWNER_MARK}${owner}${OWNER_MARK}${joined}` : joined;
  // Another computer's Drive versions aren't watched here.
  const versions = useDriveFileVersions(owner || drivePaths.length === 0 ? NO_PATHS : drivePaths);
  // `key`: the paths these cards answer. Until they answer this reply's, its files wait in their
  // cards' places rather than as pills that turn into cards a moment later.
  const [shown, setShown] = useState<{ key: string; cards: readonly EvidenceCard[] }>(() => {
    if (!key) return EMPTY_SHOWN;
    const cached = resolved.get(key);
    return cached ? { key, cards: cached.cards } : EMPTY_SHOWN;
  });

  useEffect(() => {
    if (!key) {
      setShown((current) => (current.key === "" && current.cards === EMPTY ? current : EMPTY_SHOWN));
      return;
    }
    const cached = resolved.get(key);
    if (cached) {
      setShown((current) => (current.key === key && current.cards === cached.cards ? current : { key, cards: cached.cards }));
    }
    if (cached && isFresh(cached) && versionsMatch(versions, cached.versions)) return;
    let live = true;
    void loadCards(key, versions).then((next) => {
      // A file that can't be read (gone, or its computer away) is left to its pill.
      if (live) setShown((current) => (next ? { key, cards: next.cards } : current.key === key ? current : { key, cards: EMPTY }));
    });
    return () => {
      live = false;
    };
  }, [key, versions]);

  return useMemo(() => {
    if (!key && shown.key === "" && shown.cards === EMPTY) return EMPTY_DRIVE_CARDS;
    if (shown.key === key) return shown.cards === EMPTY ? EMPTY_DRIVE_CARDS : { cards: shown.cards, pending: NO_PATHS };
    const paths = joined.split("\n");
    const wanted = new Set(paths);
    const cards = shown.cards.filter((card) => {
      const path = evidenceCardDrivePath(card);
      return path !== null && wanted.has(path);
    });
    const covered = new Set(cards.map(evidenceCardDrivePath));
    const pending = paths.filter((path) => !covered.has(path));
    return { cards: cards.length === 0 ? EMPTY : cards, pending: pending.length === 0 ? NO_PATHS : pending };
  }, [joined, key, shown]);
};
