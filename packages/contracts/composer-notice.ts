export type ComposerNoticeBase = {
  id: string;
  conversationId: string | null;
  sticky?: true;
};

export type ComposerNoticeInputOf<N extends ComposerNoticeBase> = Omit<N, "id"> & { id?: string };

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