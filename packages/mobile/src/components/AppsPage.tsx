import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import {
  indexedViewKind,
  type IndexedView,
  type ViewKind,
} from "@stella/contracts/backend/view-index";
import { useT } from "../i18n";
import { getBackendClient, useBackendView } from "../lib/backend";
import { notifyError, notifySuccess } from "../lib/haptics";
import { AppViewHost } from "../views/ViewSurface";
import { openAppView } from "../views/view-host";
import { ViewIcon } from "../views/ViewIcon";
import { authClient } from "../lib/auth-client";
import { useAppsPage } from "../lib/apps-page-store";
import { startChatWith } from "../lib/ask-stella";
import { useTabBottomInset, useWideLayout } from "../lib/bottom-bar";
import { useEmailUnseenCount } from "../lib/email";
import { useEmailFeature } from "../lib/email-feature";
import { CONTENT_MAX_FONT_SCALE } from "../lib/font-scale";
import { MAIN_TAB_HREFS } from "../lib/last-main-tab";
import { fonts } from "../theme/fonts";
import { useColors } from "../theme/theme-context";
import { useAiryList } from "./airy-list";
import { Dot, Hairline } from "./chat-settings/kit";
import { EmptyState } from "./EmptyState";
import { Icon } from "./Icon";
import { SegmentedControl } from "./SegmentedControl";
import { Text } from "./Text";

export type Shelf = "apps" | "views";

export function AppsPage() {
  const colors = useColors();
  const styles = useAiryList();
  const t = useT();
  const router = useRouter();
  const focused = useIsFocused();
  const bottomInset = useTabBottomInset();
  const wide = useWideLayout();
  const emailOn = useEmailFeature();
  const session = authClient.useSession();
  const page = useAppsPage();
  const signedIn = Boolean(session.data?.user);
  const viewIndex = useBackendView("viewIndex.list", signedIn ? {} : "skip", {
    rememberFor: session.data?.user?.id ?? null,
    persist: true,
  });
  // A backend without Stella Views answers viewIndex.list with an error: that account has no views.
  const indexFailed = Boolean(viewIndex.error);
  const allViews = useMemo(
    () => viewIndex.value ?? (indexFailed ? [] : undefined),
    [viewIndex.value, indexFailed],
  );
  const { shelf, setShelf, kindOf, move, anyViews, views, hasViews } =
    useViewShelves(allViews, setAccountViewKind);

  if (!page && !anyViews) {
    return session.isPending || signedIn ? (
      <ActivityIndicator color={colors.textMuted} style={local.loading} />
    ) : (
      <Text style={styles.detail}>Apps are unavailable. Please try again.</Text>
    );
  }

  const allApps = page?.apps ?? (anyViews ? [] : null);
  // Cloud Apps (from before views) are apps.
  const apps = shelf === "apps" ? allApps : [];
  const error = page?.error ?? null;
  const opening = page?.opening ?? null;
  const open = page?.open;
  const empty =
    !anyViews && allViews !== undefined && allApps?.length === 0 && !error;
  const email =
    emailOn && !wide ? (
      <EmailEntry onPress={() => router.push(MAIN_TAB_HREFS.email)} />
    ) : null;

  if (empty) {
    return (
      <>
        {email}
        <EmptyState
          motif="apps"
          message={t("mobile.apps.empty")}
          paused={!focused}
          action={{
            label: t("mobile.apps.emptyAction"),
            onPress: () =>
              startChatWith(router, t("mobile.apps.emptyActionPrompt")),
          }}
        />
      </>
    );
  }

  return (
    <ScrollView
      style={local.screen}
      contentContainerStyle={{ paddingBottom: bottomInset + 32 }}
      showsVerticalScrollIndicator={false}
    >
      {email}
      {email ? <Hairline space={16} /> : <View style={local.lead} />}
      {anyViews || (allApps?.length ?? 0) > 0 ? (
        <View style={local.shelf}>
          <SegmentedControl
            accessibilityLabel={t("mobile.nav.apps")}
            options={[
              { value: "apps", label: t("app.apps.tabApps") },
              { value: "views", label: t("app.apps.viewsHeading") },
            ]}
            value={shelf}
            onChange={setShelf}
          />
        </View>
      ) : null}
      {views?.map((view) => (
        <ViewRow
          key={view.id}
          view={view}
          isApp={kindOf(view) === "app"}
          onMove={move}
        />
      ))}
      {!hasViews &&
      (apps?.length ?? 0) === 0 &&
      allViews !== undefined &&
      anyViews ? (
        <Text
          style={[styles.detail, local.shelfEmpty]}
          maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
        >
          {t(
            shelf === "apps"
              ? "app.apps.emptyBodyWithViews"
              : "app.apps.viewsEmptyBody",
          )}
        </Text>
      ) : null}
      {hasViews && apps && apps.length > 0 ? <Hairline space={16} /> : null}
      <AppViewHost />
      {apps === null && !hasViews && !error ? (
        <ActivityIndicator color={colors.textMuted} style={local.loading} />
      ) : null}
      {error ? (
        <Text
          accessibilityRole="alert"
          style={[styles.detail, styles.danger, local.error]}
        >
          {error}
        </Text>
      ) : null}
      {apps?.map((app) => {
        const ready = app.status === "ready";
        return (
          <Pressable
            key={app.slug}
            accessibilityRole="button"
            accessibilityLabel={app.title}
            accessibilityState={{
              busy: opening === app.slug,
              disabled: !ready,
            }}
            disabled={opening !== null || !ready || !open}
            onPress={() => open?.(app)}
            style={({ pressed }) => [
              styles.row,
              local.row,
              pressed && styles.pressed,
            ]}
            testID={`mobile-app-${app.slug}`}
          >
            <View style={local.glyph}>
              {app.icon ? (
                <Text style={local.emoji} maxFontSizeMultiplier={1}>
                  {app.icon}
                </Text>
              ) : (
                <Icon name="apps" size={26} color={colors.text} />
              )}
            </View>
            <View style={styles.copy}>
              <Text
                style={[styles.title, !ready && styles.quiet]}
                numberOfLines={1}
                maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
              >
                {app.title}
              </Text>
              {app.error ? (
                <Text
                  style={[styles.detail, styles.danger]}
                  numberOfLines={3}
                  maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
                >
                  {app.error}
                </Text>
              ) : null}
            </View>
            {opening === app.slug ? (
              <ActivityIndicator color={colors.textMuted} />
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const setAccountViewKind = (view: IndexedView, kind: ViewKind) =>
  getBackendClient().call("viewIndex.setKind", { id: view.id, kind });

/**
 * A views index split into Apps and Views, with a press-and-hold move between them that shows at
 * once and holds until the index says the same.
 */
export function useViewShelves(
  allViews: readonly IndexedView[] | undefined,
  setKind: (view: IndexedView, kind: ViewKind) => Promise<unknown>,
) {
  const t = useT();
  // Apps lists the views that are apps (and Cloud Apps); Views keeps the reports and other one-offs.
  const [shelf, setShelf] = useState<Shelf>("apps");
  // A move shows at once; the index's own list takes over when it says the same.
  const [moving, setMoving] = useState<ReadonlyMap<string, ViewKind>>(
    new Map(),
  );
  const kindOf = useCallback(
    (view: IndexedView): ViewKind =>
      moving.get(view.id) ?? indexedViewKind(view),
    [moving],
  );
  const move = useCallback(
    (view: IndexedView, kind: ViewKind) => {
      setMoving((current) => new Map(current).set(view.id, kind));
      setKind(view, kind)
        .then(() => notifySuccess())
        .catch(() => {
          notifyError();
          setMoving((current) => {
            const next = new Map(current);
            next.delete(view.id);
            return next;
          });
          Alert.alert(t("app.apps.moveFailed"));
        });
    },
    [setKind, t],
  );
  // A move is done once the index lists the view in its new list (or no longer lists it).
  useEffect(() => {
    if (!allViews || moving.size === 0) return;
    const byId = new Map(allViews.map((view) => [view.id, view]));
    const done = [...moving].filter(([id, kind]) => {
      const view = byId.get(id);
      return !view || indexedViewKind(view) === kind;
    });
    if (done.length === 0) return;
    setMoving((current) => {
      const next = new Map(current);
      for (const [id] of done) next.delete(id);
      return next;
    });
  }, [allViews, moving]);
  const anyViews = (allViews?.length ?? 0) > 0;
  const views = useMemo(
    () =>
      allViews?.filter(
        (view) => (kindOf(view) === "app") === (shelf === "apps"),
      ),
    [allViews, kindOf, shelf],
  );
  return {
    shelf,
    setShelf,
    kindOf,
    move,
    anyViews,
    views,
    hasViews: (views?.length ?? 0) > 0,
  };
}

export function ViewRow({
  view,
  isApp,
  onMove,
}: {
  view: IndexedView;
  isApp: boolean;
  onMove: (view: IndexedView, kind: ViewKind) => void;
}) {
  const colors = useColors();
  const styles = useAiryList();
  const t = useT();
  const moveLabel = t(isApp ? "app.apps.removeView" : "app.apps.addToApps");
  const move = () => onMove(view, isApp ? "view" : "app");
  // Press and hold: Add to Apps / Remove from Apps.
  const showMenu = () => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: view.title,
          options: [moveLabel, t("mobile.common.cancel")],
          cancelButtonIndex: 1,
        },
        (index) => {
          if (index === 0) move();
        },
      );
      return;
    }
    Alert.alert(
      view.title,
      undefined,
      [
        { text: moveLabel, onPress: move },
        { text: t("mobile.common.cancel"), style: "cancel" },
      ],
      { cancelable: true },
    );
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={view.title}
      accessibilityActions={[{ name: "move", label: moveLabel }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "move") move();
      }}
      onPress={() => openAppView(view)}
      onLongPress={showMenu}
      style={({ pressed }) => [
        styles.row,
        local.row,
        pressed && styles.pressed,
      ]}
      testID={`mobile-view-${view.slug}`}
    >
      <View style={local.glyph}>
        {view.icon ? (
          <ViewIcon
            name={view.icon}
            size={26}
            color={colors.text}
            strokeWidth={1.75}
          />
        ) : (
          <Icon name="apps" size={26} color={colors.text} />
        )}
      </View>
      <View style={styles.copy}>
        <Text
          style={styles.title}
          numberOfLines={1}
          maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
        >
          {view.title}
        </Text>
      </View>
    </Pressable>
  );
}

function EmailEntry({ onPress }: { onPress: () => void }) {
  const colors = useColors();
  const styles = useAiryList();
  const t = useT();
  const unseen = useEmailUnseenCount();
  const title = t("email.title");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={unseen > 0 ? `${title}, ${unseen}` : title}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        local.email,
        pressed && styles.pressed,
      ]}
      testID="mobile-apps-email"
    >
      <View style={local.glyph}>
        <Icon name="mail" size={22} color={colors.text} />
      </View>
      <View style={styles.copy}>
        <View style={local.emailLine}>
          <Text
            style={[local.emailTitle, { color: colors.text }]}
            numberOfLines={1}
            maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
          >
            {title}
          </Text>
          {unseen > 0 ? <Dot /> : null}
        </View>
      </View>
      {unseen > 0 ? (
        <Text style={styles.trailing} maxFontSizeMultiplier={1.2}>
          {unseen > 99 ? "99+" : unseen}
        </Text>
      ) : null}
      <Icon
        name="chevron-right"
        size={15}
        color={colors.textWeaker}
        weight="semibold"
      />
    </Pressable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  lead: { height: 8 },
  shelf: { paddingBottom: 8 },
  shelfEmpty: { paddingVertical: 24, textAlign: "center" },
  loading: { marginTop: 32 },
  error: { paddingVertical: 12 },
  row: { minHeight: 66 },
  glyph: { alignItems: "center", justifyContent: "center", width: 36 },
  emoji: { fontSize: 30, lineHeight: 38 },
  email: { marginTop: 4, minHeight: 58 },
  emailLine: { alignItems: "center", flexDirection: "row", gap: 10 },
  emailTitle: {
    flexShrink: 1,
    fontFamily: fonts.sans.medium,
    fontSize: 21,
    letterSpacing: -0.4,
    lineHeight: 27,
  },
});
