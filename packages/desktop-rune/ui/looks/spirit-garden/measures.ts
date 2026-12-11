export const SLIP = { w: 52, h: 82, pitch: 58 };

export const roomFor = (count: number) => 22 + count * SLIP.pitch + 8;
