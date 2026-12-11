/**
 * The one spring the docked composer and the chat timeline above it share: Rune's list growth
 * spring (`GROWTH`, 0.32 s, no bounce). The composer shell resizes on it and the timeline's
 * end-clearance row (the room kept for the composer) glides on it, so as the composer grows or
 * shrinks the messages above move in lockstep with its top edge instead of on a different curve.
 */
export const CHAT_GLIDE = { dur: 0.32, bounce: 0 } as const;
