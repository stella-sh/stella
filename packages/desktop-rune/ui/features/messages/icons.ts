import type { IconData } from "../../kit";

const g = (body: string) => `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

export const MessagesIcons = {
  Messages: { name: "messages/messages", view: 24, body: g(`<path d="M20.25 11.6c0 4.2-3.7 7.4-8.25 7.4-1.05 0-2.06-.17-2.98-.49L4.75 20l1.2-3.55C4.6 15.1 3.75 13.43 3.75 11.6c0-4.2 3.7-7.6 8.25-7.6s8.25 3.4 8.25 7.6Z"/>`) },
  UserPlus: { name: "messages/user-plus", view: 24, body: g(`<path d="M15.5 20v-1.5a4 4 0 0 0-4-4h-4a4 4 0 0 0-4 4V20"/><circle cx="9.5" cy="7.5" r="3.75"/><path d="M19 8.5v6M22 11.5h-6"/>`) },
  Users: { name: "messages/users", view: 24, body: g(`<path d="M16 20v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V20"/><circle cx="9.5" cy="7.5" r="3.75"/><path d="M21 20v-1.5a4 4 0 0 0-3-3.87M15.5 3.9a3.75 3.75 0 0 1 0 7.2"/>`) },
  Hash: { name: "messages/hash", view: 24, body: g(`<path d="M5 9h15M4 15h15M10 3.5 8 20.5M16 3.5l-2 17"/>`) },
  Lock: { name: "messages/lock", view: 24, body: g(`<rect x="4.75" y="10.75" width="14.5" height="10" rx="2.5"/><path d="M8 10.75V7.5a4 4 0 0 1 8 0v3.25"/>`) },
  BellOff: { name: "messages/bell-off", view: 24, body: g(`<path d="M8.7 4.1A6 6 0 0 1 18 9c0 3.1.6 5.1 1.3 6.4M17 17H4.5s2-1.5 2-8c0-.6.1-1.2.3-1.8"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0M3 3l18 18"/>`) },
  Smile: { name: "messages/smile", view: 24, body: g(`<circle cx="12" cy="12" r="8.75"/><path d="M8.5 14.25s1.3 1.75 3.5 1.75 3.5-1.75 3.5-1.75M9.25 9.5h.01M14.75 9.5h.01"/>`) },
  Flag: { name: "messages/flag", view: 24, body: g(`<path d="M5 21V4.5M5 15s1.5-1.5 5-1.5 5 2 8.5 2V4.5c-3.5 0-5-2-8.5-2S5 4 5 4"/>`) },
  Ban: { name: "messages/ban", view: 24, body: g(`<circle cx="12" cy="12" r="8.75"/><path d="m5.8 5.8 12.4 12.4"/>`) },
  PanelLeft: { name: "messages/panel-left", view: 24, body: g(`<rect x="3.25" y="4.25" width="17.5" height="15.5" rx="3"/><path d="M9.25 4.25v15.5"/>`) },
  Pin: { name: "messages/pin", view: 24, body: g(`<path d="M12 17v4.5M8.5 3.5h7M9.5 3.5v5.3L6.5 13v1.5h11V13l-3-4.2V3.5"/>`) },
  Phone: { name: "messages/phone", view: 24, body: g(`<path d="M20.5 16.6v2.6a1.75 1.75 0 0 1-1.9 1.75 17.3 17.3 0 0 1-7.55-2.69 17 17 0 0 1-5.24-5.24A17.3 17.3 0 0 1 3.12 5.4 1.75 1.75 0 0 1 4.86 3.5h2.6a1.75 1.75 0 0 1 1.75 1.5c.11.84.32 1.66.6 2.45a1.75 1.75 0 0 1-.39 1.85l-1.1 1.1a14 14 0 0 0 5.24 5.24l1.1-1.1a1.75 1.75 0 0 1 1.85-.4c.79.29 1.61.5 2.45.61a1.75 1.75 0 0 1 1.5 1.78Z"/>`) },
  Compass: { name: "messages/compass", view: 24, body: g(`<circle cx="12" cy="12" r="8.75"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/>`) },
} satisfies Record<string, IconData>;