// One thing plays at a time on the phone. Its media host (mobile-rune js/audio-host.ts) sees every
// sound and video the app's own player starts, whatever started it: a play through
// `stella.engine.media.play`, an element mounted with `autoplay` (a chat voice tile's first play),
// or the player resuming on its own (the lock screen, headphones, Picture in Picture). It pauses
// its other audible clips itself and says so here, so what plays elsewhere (an iOS `<video>` the
// engine plays on binaries before `appVideo`, Music's queue) can stop too (media-dock.ts).
//
// Muted clips (a View's decorative loop) never count: they neither stop anything nor get stopped.

type Listener = (target: string | null) => void;

const listeners = new Set<Listener>();

export const phoneMedia = {
  /** Something audible started playing (`target` is its element id, when it has one). */
  started(target: string | null): void {
    for (const listener of listeners) listener(target);
  },

  onStarted(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};