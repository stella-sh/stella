import { useEffect, useMemo, useRef, useState } from "react";
import type { EvidenceCardSet } from "@stella/contracts/chat-evidence";
import { remoteConversations } from "@stella/contracts/remote-conversations";

const EMPTY: EvidenceCardSet = { cards: [], overflowCount: 0 };

// Attachment-only lines have already been removed from the reply text. A phone/browser
// has no desktop preview bridge, and even a desktop may not have the file yet.
const withFileLinks = (paths: string[], set: EvidenceCardSet): EvidenceCardSet => {
  const covered = new Set(set.cards.flatMap((card) => card.sourcePaths));
  const links = paths.filter((path) => !covered.has(path)).map((path) => ({
    id: `link:${path}`, title: path, kind: "plain" as const, sourcePaths: [path],
  }));
  return links.length ? { cards: [...set.cards, ...links], overflowCount: 0 } : set;
};

const resolved = new Map<string, EvidenceCardSet>();
const pending = new Map<string, Promise<EvidenceCardSet>>();

const requestCards = (key: string, filePaths: string[], conversationId: string | null): Promise<EvidenceCardSet> => {
  const existing = pending.get(key);
  if (existing) return existing;
  const bridge = window.desktop?.chatEvidence;
  if (!bridge) return Promise.resolve(EMPTY);
  const remote = conversationId ? remoteConversations() : null;
  const local =
    remote?.localCopy && remote.owns(conversationId)
      ? Promise.all(filePaths.map(async (path) => (await remote.localCopy!(conversationId!, path)) ?? path))
      : Promise.resolve(filePaths);
  const work = local
    .then(async (paths) => withFileLinks(paths, await bridge.cards(paths, { conversationId })))
    .then((set) => {
      resolved.set(key, set);
      return set;
    })
    .catch(() => withFileLinks(filePaths, EMPTY))
    .finally(() => {
      pending.delete(key);
    });
  pending.set(key, work);
  return work;
};

export const useEvidenceCards = (filePaths: string[], conversationId: string | null = null): EvidenceCardSet => {
  const key = `${conversationId ?? ""}\0${filePaths.join("\0")}`;
  const bridge = window.desktop?.chatEvidence;
  const latest = useRef(filePaths);
  latest.current = filePaths;
  const [set, setSet] = useState<EvidenceCardSet>(() => resolved.get(key) ?? EMPTY);

  useEffect(() => {
    const paths = latest.current;
    if (!bridge || paths.length === 0) {
      setSet(EMPTY);
      return;
    }
    const cached = resolved.get(key);
    if (cached) {
      setSet(cached);
      return;
    }
    let live = true;
    void requestCards(key, paths, conversationId).then((next) => {
      if (live) setSet(next);
    });
    return () => {
      live = false;
    };
  }, [bridge, key, conversationId]);

  return useMemo(() => !bridge && filePaths.length ? withFileLinks(filePaths, EMPTY) : set, [bridge, filePaths, set]);
};
