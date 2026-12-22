import type { IconData } from "../../kit/icons/catalog.gen";

export const STATUS_GLYPHS = {
  working: {
    name: "activity/working",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="12" cy="12" r="7.5" opacity="0.22"></circle><path d="M12 4.5a7.5 7.5 0 0 1 7.5 7.5"></path></g>',
  },
  done: {
    name: "activity/done",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6.25 12.5 3.75 3.75 7.75-8.5"></path></g>',
  },
  pending: {
    name: "activity/pending",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="12" cy="12" r="6.25"></circle></g>',
  },
  skipped: {
    name: "activity/skipped",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 12h8"></path></g>',
  },
  error: {
    name: "activity/error",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7.5"></circle><path d="M12 8.25v4.25"></path><circle cx="12" cy="15.75" r="0.85" fill="currentColor" stroke="none"></circle></g>',
  },
  asleep: {
    name: "activity/asleep",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18.75 14.1A7.25 7.25 0 0 1 9.9 5.25a7.25 7.25 0 1 0 8.85 8.85Z"></path></g>',
  },
  paused: {
    name: "activity/paused",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M9.25 7.5v9M14.75 7.5v9"></path></g>',
  },
} as const satisfies Record<string, IconData>;

export const ROW_GLYPHS = {
  open: {
    name: "activity/open",
    view: 24,
    body: '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7.75 16.25 16 8M9.25 7.75h6.75v6.75"></path></g>',
  },
} as const satisfies Record<string, IconData>;
