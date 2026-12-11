import type { IconData } from "../../../kit";

const g = (body: string) => `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

export const EmojiIcons = {
  Smileys: { name: "emoji/smileys", view: 24, body: g(`<circle cx="12" cy="12" r="8.75"/><path d="M8.5 14.25s1.3 1.75 3.5 1.75 3.5-1.75 3.5-1.75M9.25 9.5h.01M14.75 9.5h.01"/>`) },
  People: { name: "emoji/people", view: 24, body: g(`<circle cx="12" cy="8" r="3.75"/><path d="M5 20.25v-.75a5.5 5.5 0 0 1 5.5-5.5h3a5.5 5.5 0 0 1 5.5 5.5v.75"/>`) },
  Nature: { name: "emoji/nature", view: 24, body: g(`<path d="M5.25 18.75C4.5 10.5 9.5 4.75 19.25 4.5c.25 9.75-5.5 14.75-13.75 14.25Z"/><path d="M5.25 18.75 13 11"/>`) },
  Food: { name: "emoji/food", view: 24, body: g(`<path d="M4.75 10.25h11.5v3.5a5.75 5.75 0 0 1-5.75 5.75v0a5.75 5.75 0 0 1-5.75-5.75v-3.5Z"/><path d="M16.25 11.25h1a2.75 2.75 0 0 1 0 5.5h-1.6M8.5 3.75v3M12.5 3.75v3"/>`) },
  Travel: { name: "emoji/travel", view: 24, body: g(`<path d="M4.25 16.25v-3.6a2 2 0 0 1 .3-1.05l2.1-3.45a2.5 2.5 0 0 1 2.14-1.2h6.42a2.5 2.5 0 0 1 2.14 1.2l2.1 3.45a2 2 0 0 1 .3 1.05v3.6a1 1 0 0 1-1 1H5.25a1 1 0 0 1-1-1Z"/><path d="M6.75 17.25v1.5M17.25 17.25v1.5M4.75 11.75h14.5M8 14.25h.01M16 14.25h.01"/>`) },
  Activities: { name: "emoji/activities", view: 24, body: g(`<circle cx="12" cy="12" r="8.75"/><path d="M6 5.75a9.5 9.5 0 0 1 0 12.5M18 5.75a9.5 9.5 0 0 0 0 12.5"/>`) },
  Objects: { name: "emoji/objects", view: 24, body: g(`<path d="M9.25 17.25h5.5M10 20.5h4M12 3.5a6 6 0 0 0-3.75 10.7c.6.47 1 1.17 1 1.94v1.11h5.5v-1.11c0-.77.4-1.47 1-1.94A6 6 0 0 0 12 3.5Z"/>`) },
  Symbols: { name: "emoji/symbols", view: 24, body: g(`<path d="M12 19.75S4.25 15.4 4.25 9.9A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.75 2.8c0 5.5-7.75 9.85-7.75 9.85Z"/>`) },
  Flags: { name: "emoji/flags", view: 24, body: g(`<path d="M5.5 21V4.5M5.5 15s1.5-1.5 5-1.5 5 2 8.5 2V4.5c-3.5 0-5-2-8.5-2s-5 2-5 2"/>`) },
} satisfies Record<string, IconData>;