/** A wish slip, and how far apart the slips hang. */
export const SLIP = { w: 52, h: 82, pitch: 58 };

/** The margin beside the conversation in which `count` slips can hang side by side. */
export const roomFor = (count: number) => 22 + count * SLIP.pitch + 8;
