/** Live control: a running conversation in which Stella sees, answers on and works the apps on this Mac's screen. */

export type LiveRect = { x: number; y: number; width: number; height: number };

/** What Stella has drawn on the screen for the person, in screen points. */
export type LiveMark =
  | { id: string; kind: 'point'; rect: LiveRect; text: string }
  | { id: string; kind: 'box'; rect: LiveRect; text: string }
  | { id: string; kind: 'label'; x: number; y: number; text: string; ink: LiveState['ink'] }
  | { id: string; kind: 'stroke'; points: Array<{ x: number; y: number }>; color: string | null }
  | { id: string; kind: 'list'; title: string; items: Array<{ text: string; done: boolean }> };

export type LiveStatus =
  /** Not running. */
  | 'off'
  /** Opening: the microphone and the helper are starting. */
  | 'starting'
  /** Nothing to do: waiting for the person. */
  | 'ready'
  /** Working out what to do. */
  | 'thinking'
  /** Doing it. */
  | 'acting'
  /** Asked something and waiting for the answer. */
  | 'asking';

export type LiveReply = { id: number; kind: 'say' | 'ask'; text: string; done: boolean };

/** Stella's own pointer. `press` counts its clicks, so each one shows. */
export type LiveCursor = { x: number; y: number; ms: number; press: number };

/** Transient, local to the Mac running the session. Never journaled. */
export type LiveState = {
  revision: number;
  status: LiveStatus;
  /** Which running session this is; a new one starts from nothing. */
  session: number;
  /** What Stella is doing, in a few words. Null when idle. */
  title: string | null;
  /** The app in front when Stella last looked. */
  app: string;
  reply: LiveReply | null;
  cursor: LiveCursor | null;
  /** The orb's middle, in screen points: replies hang under it until the pointer is out. */
  home: { x: number; y: number };
  marks: LiveMark[];
  /** The colour and size the person asked Stella to write in. */
  ink: { color: string | null; large: boolean };
  /** Voice is on for this session (typing alone otherwise). */
  mic: boolean;
  muted: boolean;
  /** The talk-or-type field is open. */
  field: boolean;
  /** The first-run explanation is showing; nothing is seen or heard until it is accepted. */
  needsConsent: boolean;
  /** Test copies only: whether turns are being saved to a log on this computer. Null where there is no such log. */
  logging: boolean | null;
  problem: string | null;
  /** Milliseconds from the last direction to Stella's first visible response, and to its first action. */
  timing: { respondMs: number | null; actMs: number | null };
};

export type LiveHeard = {
  text: string;
  /** How the direction arrived. A spoken one may still turn out not to be for Stella. */
  source: 'voice' | 'typed';
  /** The person was judged to be calling it off, whatever words they used. */
  stop?: boolean;
  /** When they began saying it, on this computer's clock. Spoken words only. */
  startedAt?: number;
  /** When the person stopped speaking (or pressed Return), on this computer's clock. */
  endedAt: number;
};