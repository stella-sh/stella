export const invite = {
  meta: {
    /** Link-preview title (iMessage, Slack, WhatsApp…). {name} is the person who sent the invite. */
    friend: "{name} invited you to be friends on Stella",
    group: "{name} invited you to {group} on Stella",
    groupUntitled: "{name} invited you to a group on Stella",
    /** A Team is an organization's shared space in Stella Messages (channels, members). */
    team: "{name} invited you to {team} on Stella",
    description: "Open it in Stella. Free on Windows, Mac, Linux, iPhone and Android.",
  },
  members: { one: "{count} member", other: "{count} members" },
  /** Under the person's name and @handle. <b> wraps the name. */
  friendBody: "<b>{name}</b> invited you to be friends.",
  /** Under the group's name. <b> wraps the inviter's name. */
  groupBody: "<b>{name}</b> invited you to this group.",
  /** Under the Team's name. <b> wraps the inviter's name. */
  teamBody: "<b>{name}</b> invited you to join this team.",
  /** Shown as the title when a group has no name. */
  untitledGroup: "A group",
  open: "Open in Stella",
  browser: "Continue in your browser",
  /** <link> opens the download choices. */
  noApp: "Don't have Stella? <link>Download it</link>",
  noAppPhone: "Don't have Stella? <link>Get the app</link>",
  missing: {
    title: "Get Stella to open this invite",
    desktop: "Install it and the invite is waiting for you.",
    phone: "Once it's installed, open this link again.",
    terminal: "Or install from a terminal",
    otherSystems: "Other systems",
    copyLink: "Copy link",
  },
  invalid: {
    title: "This invite doesn't work",
    body: "Ask whoever sent it for a new link.",
    home: "Go to Stella",
  },
  busy: {
    title: "Try again in a moment",
    body: "This invite can't load right now.",
    retry: "Try again",
  },
};