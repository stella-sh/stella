import type { IconData } from "../../kit";

const g = (body: string) => `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

export const CallIcons = {
  Phone: { name: "calls/phone", view: 24, body: g(`<path d="M20.5 16.6v2.6a1.75 1.75 0 0 1-1.9 1.75 17.3 17.3 0 0 1-7.55-2.69 17 17 0 0 1-5.24-5.24A17.3 17.3 0 0 1 3.12 5.4 1.75 1.75 0 0 1 4.86 3.5h2.6a1.75 1.75 0 0 1 1.75 1.5c.11.84.32 1.66.6 2.45a1.75 1.75 0 0 1-.39 1.85l-1.1 1.1a14 14 0 0 0 5.24 5.24l1.1-1.1a1.75 1.75 0 0 1 1.85-.4c.79.29 1.61.5 2.45.61a1.75 1.75 0 0 1 1.5 1.78Z"/>`) },
  PhoneOff: { name: "calls/phone-off", view: 24, body: g(`<path d="M3.6 13.9c-.4-.4-.6-.9-.6-1.5.1-1 .5-1.9 1.3-2.5C6.6 8 9.2 7 12 7s5.4 1 7.7 2.9c.8.6 1.2 1.5 1.3 2.5 0 .6-.2 1.1-.6 1.5l-1.3 1.3c-.6.6-1.6.7-2.3.2l-1.5-1c-.5-.3-.8-.9-.8-1.5v-1.6A11 11 0 0 0 12 10.8c-.9 0-1.7.1-2.5.4v1.6c0 .6-.3 1.2-.8 1.5l-1.5 1c-.7.5-1.7.4-2.3-.2Z"/>`) },
  Mic: { name: "calls/mic", view: 24, body: g(`<rect x="9" y="2.75" width="6" height="11.5" rx="3"/><path d="M5.5 10.75v.75a6.5 6.5 0 0 0 13 0v-.75M12 18v3.25"/>`) },
  MicOff: { name: "calls/mic-off", view: 24, body: g(`<path d="M3 3l18 18"/><path d="M15 9.4V5.75a3 3 0 0 0-5.65-1.4M9 9v2.5a3 3 0 0 0 4.9 2.33"/><path d="M18.5 10.75v.75c0 1-.22 1.94-.62 2.78M5.5 10.75v.75a6.5 6.5 0 0 0 10.4 5.2M12 18v3.25"/>`) },
  Headphones: { name: "calls/headphones", view: 24, body: g(`<path d="M3.75 18.25V12a8.25 8.25 0 0 1 16.5 0v6.25"/><path d="M20.25 15v3a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-2.5a2 2 0 0 1 2-2h3ZM3.75 15v3a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-2.5a2 2 0 0 0-2-2h-3Z"/>`) },
  HeadphonesOff: { name: "calls/headphones-off", view: 24, body: g(`<path d="M3 3l18 18"/><path d="M6.1 6.2A8.2 8.2 0 0 0 3.75 12v6.25M9 4.3A8.25 8.25 0 0 1 20.25 12v3.5"/><path d="M3.75 15v3a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-2.5a2 2 0 0 0-2-2h-3ZM15.25 15.25V18a2 2 0 0 0 2 2h1a2 2 0 0 0 1.4-.6"/>`) },
  Video: { name: "calls/video", view: 24, body: g(`<rect x="2.75" y="6" width="13" height="12" rx="2.5"/><path d="m15.75 10.25 4.1-2.6a.9.9 0 0 1 1.4.76v7.18a.9.9 0 0 1-1.4.76l-4.1-2.6"/>`) },
  VideoOff: { name: "calls/video-off", view: 24, body: g(`<path d="M3 3l18 18"/><path d="M8.5 6h4.75a2.5 2.5 0 0 1 2.5 2.5v4.75M15.75 15.5a2.5 2.5 0 0 1-2.5 2.5h-8a2.5 2.5 0 0 1-2.5-2.5v-7A2.5 2.5 0 0 1 4.6 6.1"/><path d="m15.75 10.25 4.1-2.6a.9.9 0 0 1 1.4.76v7.18a.9.9 0 0 1-.6.85"/>`) },
  Screen: { name: "calls/screen", view: 24, body: g(`<rect x="2.75" y="3.75" width="18.5" height="12.5" rx="2.5"/><path d="M8.5 20.25h7M12 16.25v4M9.25 10l2.75-2.75L14.75 10M12 7.5v5.5"/>`) },
  ScreenOff: { name: "calls/screen-off", view: 24, body: g(`<rect x="2.75" y="3.75" width="18.5" height="12.5" rx="2.5"/><path d="M8.5 20.25h7M12 16.25v4M9.75 7.75l4.5 4.5M14.25 7.75l-4.5 4.5"/>`) },
  Settings: { name: "calls/settings", view: 24, body: g(`<path d="M4 6.5h10M18 6.5h2M4 12h3M11 12h9M4 17.5h8M16 17.5h4"/><circle cx="16" cy="6.5" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="14" cy="17.5" r="2"/>`) },
  Speaker: { name: "calls/speaker", view: 24, body: g(`<path d="M11 5 6.5 8.75H3.75a1 1 0 0 0-1 1v4.5a1 1 0 0 0 1 1H6.5L11 19Z"/><path d="M15.5 8.75a4.6 4.6 0 0 1 0 6.5M18.5 5.75a8.85 8.85 0 0 1 0 12.5"/>`) },
  SpeakerOff: { name: "calls/speaker-off", view: 24, body: g(`<path d="M11 5 6.5 8.75H3.75a1 1 0 0 0-1 1v4.5a1 1 0 0 0 1 1H6.5L11 19Z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>`) },
  ChevronUp: { name: "calls/chevron-up", view: 24, body: g(`<path d="m6.5 14.5 5.5-5.5 5.5 5.5"/>`) },
} satisfies Record<string, IconData>;