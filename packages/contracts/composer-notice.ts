/**
 * The notice above the composer, the same on the phone and the desktop: each app has its own notice type
 * (their buttons differ) and draws it; which notice shows, what replaces what, and what closes live here.
 */
export type ComposerNoticeBase = {
  id: string;
  /** The conversation it belongs to; null shows in any conversation without one of its own. */
  conversationId: string | null;
  /**
   * Standing state with an action of its own (a paused turn's Resume): a newer notice in the
   * conversation shows over it instead of replacing it, and closing that one shows it again. It
   * leaves only by its own id (dismissed, or replaced by a notice with the same id).
   */
  sticky?: true;
};

export type ComposerNoticeInputOf<N extends ComposerNoticeBase> = Omit<N, "id"> & { id?: string };

/** The newest notice shows; an older sticky one shows again once the notices over it close. */
export const selectComposerNotice = <N extends ComposerNoticeBase>(
  entries: readonly N[],
  conversationId: string | null | undefined,
): N | null => {
  const scoped = conversationId ? entries.findLast((entry) => entry.conversationId === conversationId) : undefined;
  if (scoped) return scoped;
  return entries.findLast((entry) => entry.conversationId === null) ?? null;
};

export const createComposerNoticeStore = <N extends ComposerNoticeBase>() => {
  let notices: readonly N[] = [];
  const listeners = new Set<() => void>();
  let nextId = 0;

  const set = (next: readonly N[]) => {
    notices = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: (): readonly N[] => notices,
    /** A conversation shows one notice at a time: a new one replaces the others there, except sticky ones, which wait under it. */
    show: (input: ComposerNoticeInputOf<N>): string => {
      const id = input.id ?? `composer-notice-${++nextId}`;
      set([
        ...notices.filter(
          (entry) => entry.id !== id && (entry.sticky || entry.conversationId !== input.conversationId),
        ),
        { ...input, id } as N,
      ]);
      return id;
    },
    dismiss: (id: string): void => {
      if (!notices.some((entry) => entry.id === id)) return;
      set(notices.filter((entry) => entry.id !== id));
    },
    /** Clears the conversation's notices and the ones belonging to none, except those `keep` holds on to. */
    clear: (conversationId: string | null | undefined, keep?: (notice: N) => boolean): void => {
      const remaining = notices.filter(
        (entry) =>
          keep?.(entry) || (entry.conversationId !== null && entry.conversationId !== (conversationId ?? null)),
      );
      if (remaining.length === notices.length) return;
      set(remaining);
    },
  };
};