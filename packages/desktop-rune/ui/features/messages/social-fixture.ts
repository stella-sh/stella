import type { SocialCommunity, SocialContact, SocialConversation, SocialInbox, SocialMessage, SocialPerson, SocialProfile, SocialThread } from "@stella/contracts/backend/social";

// Invented sample people and conversations that stand in for the backend's live views until it is wired in.

const pid = (seed: string) => `p_${(seed + "abcdefghijklmnopqrstuvwxyz234567").slice(0, 26)}`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.now();

const person = (seed: string, name: string, handle: string, presence?: SocialPerson["presence"], status?: string): SocialPerson => ({ id: pid(seed), name, handle, avatarUrl: null, ...(presence ? { presence } : {}), ...(status ? { status } : {}) });

export const FIXTURE_ME: SocialProfile = { ...person("jordan", "Jordan Lee", "jordanlee"), bio: "", requestPolicy: "everyone", showActive: true, createdAt: now - 400 * 24 * HOUR };

const ana = person("anaruiz", "Ana Ruiz", "anaruiz", "online");
const kenji = person("kenjimori", "Kenji Mori", "kenji", "online", "Heads down until 3");
const priya = person("priyashah", "Priya Shah", "priya", "idle");
const theo = person("theomartin", "Theo Martin", "theo_m", "offline");
const lena = person("lenafischer", "Lena Fischer", "lenaf", "online");
const marcus = person("marcusbell", "Marcus Bell", "marcus", "offline");
const omar = person("omarhaddad", "Omar Haddad", "omarh");
const zoe = person("zoepark", "Zoe Park", "zoepark");
const iris = person("irisnovak", "Iris Novak", "iris", "online", "In Lisbon this week");
const dev = person("devpatel", "Dev Patel", "devp", "idle");

const PEOPLE: Record<string, SocialPerson> = Object.fromEntries([FIXTURE_ME, ana, kenji, priya, theo, lena, marcus, omar, zoe, iris, dev].map((p) => [p.id, { id: p.id, name: p.name, handle: p.handle, avatarUrl: p.avatarUrl, ...(p.presence ? { presence: p.presence } : {}), ...(p.status ? { status: p.status } : {}) }]));

export const FIXTURE_IMAGE = process.env.STELLA_RUNE_ROOT ? `${process.env.STELLA_RUNE_ROOT}/ui/features/messages/fixture/trail.jpg` : new URL("./fixture/trail.jpg", import.meta.url).pathname;

type Draft = Omit<SocialMessage, "seq" | "id" | "attachments" | "replyTo" | "reactions" | "mentionsMe" | "system" | "editedAt" | "deleted" | "pinned" | "linkPreview"> & Partial<SocialMessage>;

const thread = (conversationId: string, drafts: Draft[]): SocialMessage[] =>
  drafts.map((d, i) => ({
    id: `${conversationId}:${i + 1}`,
    seq: i + 1,
    attachments: [],
    replyTo: null,
    reactions: [],
    mentionsMe: false,
    pinned: false,
    linkPreview: null,
    system: null,
    editedAt: null,
    deleted: false,
    ...d,
  }));

const msg = (author: SocialPerson, minsAgo: number, text: string, extra: Partial<SocialMessage> = {}): Draft => ({ authorId: author.id, text, createdAt: now - minsAgo * MIN, ...extra });

const preview = (m: SocialMessage) => ({ seq: m.seq, at: m.createdAt, authorId: m.authorId, authorName: m.authorId ? (PEOPLE[m.authorId]?.name ?? "") : "", text: m.text || (m.attachments.length ? "Photo" : "") });

const anaThread = (() => {
  const base = thread("dm-ana", [
    msg(ana, 26 * 60, "Did you ever finish that trail guide you were writing?"),
    msg(FIXTURE_ME, 25.8 * 60, "Almost! Two sections left. Why, planning something?"),
    msg(ana, 25.5 * 60, "Maybe 👀 Kenji keeps talking about the ridge loop"),
    msg(FIXTURE_ME, 62, "Sent you the map from last time. The north fork is the nicer way up.", { via: "stella", attachments: [] }),
    msg(ana, 48, "", { attachments: [{ id: "att-trail", name: "ridge.jpg", contentType: "image/jpeg", bytes: 182_000, width: 960, height: 720 }] }),
    msg(ana, 47, "This was the view at the top last October. Worth the 5am start."),
    msg(FIXTURE_ME, 31, "Okay that's unreal. I'm in."),
    msg(ana, 6, "Are you still up for Saturday? Kenji can drive."),
    msg(ana, 5, "We'd leave around 6 so we beat the heat"),
  ]);
  base[6]!.replyTo = preview(base[5]!);
  base[5]!.reactions = [{ emoji: "❤️", count: 1, mine: true }];
  base[4]!.reactions = [{ emoji: "🔥", count: 1, mine: true }];
  base[7]!.replyTo = null;
  return base;
})();

const climbingThread = (() => {
  const base = thread("grp-climb", [
    { authorId: ana.id, text: "", createdAt: now - 3 * 24 * HOUR, system: { event: "created", actorId: ana.id } },
    { authorId: ana.id, text: "", createdAt: now - 3 * 24 * HOUR + MIN, system: { event: "added", actorId: ana.id, targetIds: [kenji.id, theo.id, FIXTURE_ME.id] } },
    msg(theo, 3 * 60, "Gym is doing a setting reset on Thursday, new problems all over the cave"),
    msg(kenji, 2.9 * 60, "finally, the purple ones were getting old"),
    msg(FIXTURE_ME, 2.5 * 60, "Thursday works for me. 7pm?"),
    msg(ana, 40, "7 is good. @jordanlee can you bring the spare chalk bag?", { mentionsMe: true }),
    msg(kenji, 22, "I'll grab a day pass for my cousin too"),
    msg(theo, 9, "Booked the 7:00 slot for four 🧗"),
    msg(kenji, 8, "legend"),
  ]);
  base[7]!.reactions = [{ emoji: "🙌", count: 3, mine: true }];
  base[8]!.replyTo = preview(base[7]!);
  return base;
})();

const generalThread = (() => {
  const base = thread("team-nw:general", [
    msg(iris, 5 * 60, "Morning all. Client review moved to Thursday 10:00, same room"),
    msg(dev, 4.6 * 60, "Thanks Iris. I'll update the deck tonight"),
    msg(priya, 3 * 60, "Reminder: expense reports for November are due Friday 🙏"),
    msg(lena, 70, "Brand refresh v3 is up for comments: https://northwind.studio/brand/v3", { linkPreview: { url: "https://northwind.studio/brand/v3", title: "Brand refresh v3", description: "New wordmark, a warmer palette and the type scale for web and print.", siteName: "northwind.studio", imageAttachmentId: null } }),
    msg(iris, 52, "The new wordmark is so much cleaner. Love the warmer orange"),
    msg(lena, 50, "Comments by Wednesday please, then it goes to the client:\n1. Wordmark\n2. Palette\n3. Type scale", { pinned: true }),
    msg(dev, 18, "Left a few notes on the type scale, the H3 feels a touch small on mobile"),
    msg(FIXTURE_ME, 12, "Agree with Dev. Otherwise 👏 this is great work Lena"),
    msg(priya, 3, "Can we get @everyone's comments in by Wed EOD? Thanks!"),
  ]);
  base[4]!.reactions = [{ emoji: "🧡", count: 6, mine: true }, { emoji: "👍", count: 3, mine: false }];
  base[6]!.reactions = [{ emoji: "➕", count: 4, mine: true }];
  base[7]!.replyTo = preview(base[6]!);
  return base;
})();

const kenjiThread = thread("dm-kenji", [msg(kenji, 30 * 60, "did you see the forecast for saturday"), msg(FIXTURE_ME, 29 * 60, "Clear all day apparently"), msg(kenji, 28 * 60, "haha fair, I'll stop worrying")]);
const priyaThread = thread("dm-priya", [msg(FIXTURE_ME, 3 * 24 * 60, "Thanks for the recipe!"), msg(priya, 95, "Made it again last night, added lime. Game changer")]);
const flatThread = thread("grp-flat", [msg(lena, 26 * 60, "Bins go out tonight"), msg(marcus, 20 * 60, "Who took the last oat milk 😤"), msg(lena, 19 * 60, "guilty, buying more today")]);
const designThread = thread("team-nw:design", [msg(lena, 2 * 24 * 60, "Uploaded the final icon set to the shared drive"), msg(dev, 26 * 60, "Looks great on dark too")]);
const launchThread = thread("team-nw:launch", [msg(kenji, 7 * 60, "Launch checklist is 80% green, blockers in the doc"), msg(iris, 6.5 * 60, "I'll take the press kit")]);

const ACTIVITY: Record<string, SocialThread["activity"]> = { "grp-climb": [{ personId: kenji.id, kind: "typing" }], "team-nw:general": [{ personId: dev.id, kind: "typing" }] };

export const FIXTURE_BROWSE_CHANNELS = ["random", "engineering", "watercooler"];

type Fixture = { conversation: SocialConversation; messages: SocialMessage[] };

const conv = (id: string, kind: SocialConversation["kind"], title: string, messages: SocialMessage[], extra: Partial<SocialConversation>): Fixture => {
  const last = messages[messages.length - 1] ?? null;
  return {
    conversation: {
      id,
      kind,
      title,
      avatarUrl: null,
      peer: null,
      communityId: null,
      memberCount: 2,
      last: last ? preview(last) : null,
      lastReadSeq: last?.seq ?? 0,
      unread: 0,
      mentioned: false,
      notify: "all",
      canSend: true,
      sortAt: last?.createdAt ?? now,
      joined: true,
      private: false,
      topic: "",
      call: null,
      ...extra,
    },
    messages,
  };
};

const fixtures: Fixture[] = [
  conv("dm-ana", "dm", ana.name, anaThread, { peer: ana, unread: 2, lastReadSeq: 7 }),
  conv("grp-climb", "group", "Weekend climbing", climbingThread, { memberCount: 4, unread: 4, mentioned: true, lastReadSeq: 5 }),
  conv("dm-priya", "dm", priya.name, priyaThread, { peer: priya, unread: 1, lastReadSeq: 1 }),
  conv("dm-kenji", "dm", kenji.name, kenjiThread, { peer: kenji }),
  conv("grp-flat", "group", "Flat 4B", flatThread, { memberCount: 3, notify: "none", unread: 3, lastReadSeq: 0 }),
  conv("team-nw:general", "channel", "general", generalThread, { communityId: "team-nw", memberCount: 24, unread: 9, mentioned: true, lastReadSeq: 0, topic: "Company-wide news and questions" }),
  conv("team-nw:design", "channel", "design", designThread, { communityId: "team-nw", memberCount: 9, topic: "Work in progress, critique welcome" }),
  conv("team-nw:launch", "channel", "launch-week", launchThread, { communityId: "team-nw", memberCount: 12, unread: 2, lastReadSeq: 0, private: true, call: { participants: 3, startedAt: now - 14 * MIN } }),
];

const contact = (p: SocialPerson, relation: SocialContact["relation"], daysAgo: number, dm: string | null = null): SocialContact => ({ ...p, relation, nickname: null, since: now - daysAgo * 24 * HOUR, dmConversationId: dm });

type State = { inbox: SocialInbox; friends: SocialContact[]; blocked: SocialContact[]; threads: Map<string, SocialMessage[]> };

const buildInbox = (): State => {
  const communityChannels = fixtures.filter((f) => f.conversation.communityId === "team-nw").map((f) => f.conversation);
  const community: SocialCommunity = { id: "team-nw", name: "Northwind Studio", iconUrl: null, memberCount: 24, role: "admin", notify: "all", channels: communityChannels };
  const conversations = fixtures.filter((f) => f.conversation.kind !== "channel").map((f) => f.conversation);
  return {
    inbox: {
      me: FIXTURE_ME,
      standing: "ok",
      conversations,
      communities: [community],
      incomingRequests: [contact(omar, "incoming", 0.2)],
      outgoingRequests: [contact(zoe, "outgoing", 1)],
      unread: 0,
    },
    friends: [contact(ana, "friend", 300, "dm-ana"), contact(kenji, "friend", 280, "dm-kenji"), contact(priya, "friend", 200, "dm-priya"), contact(theo, "friend", 150), contact(lena, "friend", 90), contact(marcus, "friend", 60)],
    blocked: [],
    threads: new Map(fixtures.map((f) => [f.conversation.id, f.messages])),
  };
};

let state = buildInbox();
const listeners = new Set<() => void>();
let inboxSnapshot: SocialInbox = withTotals(state.inbox);
const threadSnapshots = new Map<string, SocialThread>();

function withTotals(inbox: SocialInbox): SocialInbox {
  const counted = (c: SocialConversation) => (c.notify === "none" ? 0 : c.notify === "mentions" ? (c.mentioned ? 1 : 0) : c.unread);
  const unread = inbox.conversations.reduce((sum, c) => sum + counted(c), 0) + inbox.communities.reduce((sum, com) => sum + (com.notify === "none" ? 0 : com.channels.reduce((s, c) => s + counted(c), 0)), 0);
  return { ...inbox, unread };
}

const emit = () => {
  inboxSnapshot = withTotals(state.inbox);
  threadSnapshots.clear();
  listeners.forEach((l) => l());
};

export const fixtureStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  inbox: () => inboxSnapshot,
  contacts: () => ({ friends: state.friends, blocked: state.blocked }),
  thread(conversationId: string): SocialThread {
    const held = threadSnapshots.get(conversationId);
    if (held) return held;
    const conversation = findConversation(conversationId);
    const snapshot: SocialThread = { conversation, messages: state.threads.get(conversationId) ?? [], people: PEOPLE, hasOlder: false, activity: ACTIVITY[conversationId] ?? [] };
    threadSnapshots.set(conversationId, snapshot);
    return snapshot;
  },
  attachmentPath: (_attachmentId: string) => FIXTURE_IMAGE,
  update(change: (s: State) => void) {
    change(state);
    emit();
  },
  reset() {
    state = buildInbox();
    emit();
  },
};

export function findConversation(conversationId: string): SocialConversation | null {
  return state.inbox.conversations.find((c) => c.id === conversationId) ?? state.inbox.communities.flatMap((com) => com.channels).find((c) => c.id === conversationId) ?? null;
}

export function patchConversation(s: State, conversationId: string, patch: (c: SocialConversation) => SocialConversation) {
  s.inbox = {
    ...s.inbox,
    conversations: s.inbox.conversations.map((c) => (c.id === conversationId ? patch(c) : c)),
    communities: s.inbox.communities.map((com) => ({ ...com, channels: com.channels.map((c) => (c.id === conversationId ? patch(c) : c)) })),
  };
}

export const fixturePeople = PEOPLE;
export const fixturePreview = preview;