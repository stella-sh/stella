import type { IconData } from "../../../kit";

const g = (body: string) => `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

export const SearchIcons = {
  PinOff: { name: "messages/pin-off", view: 24, body: g(`<path d="M12 17v4.5M8.5 3.5h7M14.5 3.5v5.3l3 4.2v1.5h-3M9.5 6.5v2.3L6.5 13v1.5H14M3.5 3.5l17 17"/>`) },
  CornerDownLeft: { name: "messages/corner-down-left", view: 24, body: g(`<path d="M9 10.5 4.5 15 9 19.5"/><path d="M19.5 4.5v6.5a4 4 0 0 1-4 4h-11"/>`) },
} satisfies Record<string, IconData>;