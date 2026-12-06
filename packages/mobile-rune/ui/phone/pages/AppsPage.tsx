import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { useEmailUnseenCount } from "@/features/email/email-unseen";
import { translateNow, useT } from "@/shared/i18n";
import { showToast } from "@/ui/toast";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { openIndexedView } from "../../../../desktop-rune/ui/apps/open-indexed-view";
import { setViewKind, useIndexedViews, viewKindOf } from "../../../../desktop-rune/ui/apps/view-kind";
import { contextMenu } from "../../../../desktop-rune/ui/chat/context-menu";
import { useViewIcon } from "../../../../desktop-rune/ui/views/ViewRenderer";
import { glyph } from "../icons";
import { useStartChatWith } from "../ask";
import { Dot, GUTTER, TEXT, useRn } from "../kit";
import { topBarOverride } from "../topbar-override";
import { EmptyState } from "./EmptyState";
import { MusicLibraryList, MusicSection } from "../../../../desktop-rune/ui/shell/sidebar-sections/MusicSection";
import { EmailPage } from "./email/EmailPage";
import { emailTarget as emailTargetStore, useEmailTarget } from "./email/email-target";
import { alpha, useTokens } from "../../../../desktop-rune/ui/theme";
import { keyboardInset, usePhoneInsets } from "../insets";

// packages/mobile's Apps tab (AppsPage): Email and Music at the top, then the account's apps (views kept as
// apps), every row in Email's big type with nothing between them, or the
// orbiting empty state. Other views (reports, comparisons, one-offs) live in the Files tab;
// holding an app here moves it back there.

const TITLE = TEXT.rowLabel;
const ROW_H = 56;
const ICON = 22;

const openView = (view: IndexedView) => {
  openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
};

const viewMenuFor = (view: IndexedView) =>
  contextMenu(() => {
    const app = viewKindOf(view) === "app";
    return [[{ label: translateNow("contextMenu.open"), run: () => openView(view) }], [{ label: translateNow(app ? "app.apps.removeView" : "app.apps.addToApps"), run: () => setViewKind(view, app ? "view" : "app") }]];
  });

const AppRow = memo(function AppRow({ id, title, glyphNode, onPress, onContextMenu }: { id: string; title: string; glyphNode: ReactNode; onPress: () => void; onContextMenu?: ReturnType<typeof contextMenu> }) {
  const c = useRn();
  return (
    <row id={id} role="button" label={title} focusable minH={ROW_H} py={9} gap={14} align="center" pressScale={0.985} onPress={onPress} onContextMenu={onContextMenu}>
      <box w={28} center shrink={false}>
        {glyphNode}
      </box>
      <col grow={1} minW={0} gap={2}>
        <text {...TITLE} color={c.text} maxLines={1}>
          {title}
        </text>
      </col>
      <Icon icon={glyph("chevron-right")} size={15} color={c.textWeaker} />
    </row>
  );
});

function ViewRow({ view }: { view: IndexedView }) {
  const c = useRn();
  const icon = useViewIcon(view.icon) ?? glyph("apps");
  return <AppRow id={`phone-view-${view.id.replace(/[^\w-]/gu, "_").slice(-60)}`} title={view.title} glyphNode={<Icon icon={icon} size={ICON} color={c.text} />} onPress={() => openView(view)} onContextMenu={viewMenuFor(view)} />;
}

function EmailEntry({ onPress }: { onPress: () => void }) {
  const c = useRn();
  const t = useT();
  const unseen = useEmailUnseenCount();
  const title = t("email.title");
  return (
    <row id="phone-apps-email" role="button" label={unseen > 0 ? `${title}, ${unseen}` : title} focusable minH={ROW_H} py={9} gap={14} align="center" pressScale={0.985} onPress={onPress}>
      <box w={28} center shrink={false}>
        <Icon icon={glyph("mail")} size={ICON} color={c.text} />
      </box>
      <row grow={1} minW={0} gap={10} align="center">
        <text {...TITLE} color={c.text} maxLines={1} shrink>
          {title}
        </text>
        {unseen > 0 ? <Dot /> : null}
      </row>
      {unseen > 0 ? (
        <text {...TEXT.listTrailing} color={c.textMuted}>
          {unseen > 99 ? "99+" : String(unseen)}
        </text>
      ) : null}
      <Icon icon={glyph("chevron-right")} size={15} color={c.textWeaker} />
    </row>
  );
}

function MusicEntry({ onPress }: { onPress: () => void }) {
  const c = useRn();
  const t = useT();
  return <AppRow id="phone-apps-music" title={t("music.title")} glyphNode={<Icon icon={glyph("music")} size={ICON} color={c.text} />} onPress={onPress} />;
}

function AppsList({ views, active, bottom, onEmail, onMusic }: { views: readonly IndexedView[] | undefined; active: boolean; bottom: number; onEmail: () => void; onMusic: () => void }) {
  const c = useRn();
  const t = useT();
  const startChatWith = useStartChatWith();
  const { hasConnectedAccount, isLoading: sessionLoading } = useAuthSessionState();
  const signedIn = hasConnectedAccount || sessionLoading;
  const appViews = useMemo(() => views?.filter((view) => viewKindOf(view) === "app") ?? [], [views]);
  const email = (
    <>
      <EmailEntry onPress={onEmail} />
      <MusicEntry onPress={onMusic} />
    </>
  );
  const empty = signedIn && views !== undefined && appViews.length === 0;

  if (!signedIn) {
    return (
      <col grow={1} minH={0} px={GUTTER}>
        <text {...TEXT.listDetail} color={c.textMuted} pt={14}>
          {t("mobile.sidebar.signedOutHint")}
        </text>
      </col>
    );
  }
  if (empty) {
    return (
      <col grow={1} minH={0}>
        <col px={GUTTER}>{email}</col>
        <EmptyState id="phone-apps-empty" motif="apps" message={t("mobile.apps.empty")} action={{ label: t("mobile.apps.emptyAction"), onPress: () => startChatWith(t("mobile.apps.emptyActionPrompt")) }} live={active} bottom={bottom} />
      </col>
    );
  }
  return (
    <col id="phone-apps-list" role="list" grow={1} minH={0} scrollY px={GUTTER} pb={bottom + 32}>
      <box h={8} />
      {email}
      {appViews.map((view) => (
        <ViewRow key={view.id} view={view} />
      ))}
    </col>
  );
}

/** Music's scroll ends above the tab bar: what continues below (the Library row) fades into the page there instead of being cut through. */
function ScrollFoot() {
  const bg = useTokens().c.background;
  return <box absolute={{ left: 0, right: 0, bottom: 0 }} h={24} inert gradient={{ angle: 180, stops: [[0, alpha(bg, 0)], [1, bg]] }} />;
}

export function AppsPage({ active, bottom }: { active: boolean; bottom: number }) {
  const t = useT();
  // Music's and Email's scrolls end above the keyboard while it is up, so the field it is for
  // (Music's "Guide it", an email's reply) can scroll into view over it (ui/phone/keyboard-reveal.ts).
  const keyboardUp = usePhoneInsets().keyboard > 0;
  const views = useIndexedViews();
  const [email, setEmail] = useState(false);
  const [emailSeen, setEmailSeen] = useState(false);
  const showEmail = email;
  // Music, like Email, is a page pushed over the list. Once opened it stays mounted, so a song goes
  // on playing when you go back to the list, to another tab, or out of the app.
  const [musicOpen, setMusicOpen] = useState(false);
  const [musicSeen, setMusicSeen] = useState(false);
  const showMusic = musicOpen && !showEmail;
  // The Music library is a page pushed over Music, as a folder is in Files; picking a song plays it and comes back.
  const [musicLibrary, setMusicLibrary] = useState(false);
  const showMusicLibrary = showMusic && musicLibrary;
  // A notification or the Inbox opens Email over the list (EmailView then shows the item it's about, if any).
  const emailTarget = useEmailTarget();
  useEffect(() => {
    if (!emailTarget) return;
    setEmail(true);
    if (emailTarget.itemId === null) emailTargetStore.done(null);
  }, [emailTarget]);

  // Email and Music are pages pushed over the list: the top bar titles them and its back button returns.
  useEffect(() => {
    if (showEmail) {
      topBarOverride.set("apps", { title: t("email.title"), back: { label: t("mobile.nav.apps"), onPress: () => setEmail(false) } });
    } else if (showMusicLibrary) {
      topBarOverride.set("apps", { title: t("music.library"), back: { label: t("music.title"), onPress: () => setMusicLibrary(false) } });
    } else if (showMusic) {
      topBarOverride.set("apps", { title: t("music.title"), back: { label: t("mobile.nav.apps"), onPress: () => setMusicOpen(false) } });
    } else {
      topBarOverride.set("apps", null);
    }
  }, [showEmail, showMusic, showMusicLibrary, t]);
  useEffect(
    () =>
      topBarOverride.onReset("apps", () => {
        setEmail(false);
        setMusicOpen(false);
        setMusicLibrary(false);
      }),
    [],
  );
  useEffect(() => {
    if (showEmail) setEmailSeen(true);
  }, [showEmail]);
  useEffect(() => {
    if (showMusic) setMusicSeen(true);
  }, [showMusic]);

  return (
    <col w="full" grow={1} minH={0}>
      <col w="full" grow={1} minH={0} hidden={showEmail || showMusic}>
        <AppsList views={views.value} active={active && !showEmail && !showMusic} bottom={bottom} onEmail={() => setEmail(true)} onMusic={() => setMusicOpen(true)} />
      </col>
      {musicSeen ? (
        <col id="phone-music-page" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={!showMusic} x={showMusic ? 0 : 40} opacity={showMusic ? 1 : 0} motion={{ dur: 0.3, bounce: 0 }} pb={bottom} keyboard={keyboardInset(bottom, keyboardUp)}>
          <col w="full" grow={1} minH={0} hidden={showMusicLibrary}>
            <MusicSection active={active && showMusic && !showMusicLibrary} onOpenLibrary={() => setMusicLibrary(true)} />
            {/* Over the keyboard the scroll's end is where the field sits, not a row to fade out. */}
            {keyboardUp ? null : <ScrollFoot />}
          </col>
          <col id="phone-music-library" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={!showMusicLibrary} x={showMusicLibrary ? 0 : 40} opacity={showMusicLibrary ? 1 : 0} motion={{ dur: 0.3, bounce: 0 }}>
            <col w="full" grow={1} minH={0} scrollY px={GUTTER - 12} pt={8} pb={32}>
              <MusicLibraryList onPicked={() => setMusicLibrary(false)} />
            </col>
          </col>
        </col>
      ) : null}
      {emailSeen ? (
        <col id="phone-email-page" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hidden={!showEmail} x={showEmail ? 0 : 40} opacity={showEmail ? 1 : 0} motion={{ dur: 0.3, bounce: 0 }} keyboard={keyboardInset(0, keyboardUp)}>
          <EmailPage active={active && showEmail} bottom={bottom} />
        </col>
      ) : null}
    </col>
  );
}
