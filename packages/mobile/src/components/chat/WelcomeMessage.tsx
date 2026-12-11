import { memo } from "react";
import { StyleSheet, View } from "react-native";
import {
  MEET_STELLA_GUIDE_PATH,
  MEET_STELLA_GUIDE_SLUG,
  MEET_STELLA_GUIDE_TITLE,
} from "@stella/contracts/welcome-message";
import {
  MEET_STELLA_WELCOME_RESTING_VIEW_PATH,
  MEET_STELLA_WELCOME_VIEW_PATH,
} from "@stella/contracts/meet-stella-welcome-view";
import { useT } from "../../i18n";
import type { ChatArtifact } from "../../types";
import type { Colors } from "../../theme/colors";
import { useMeetStellaWelcomeSource } from "../../views/meet-stella-source";
import { viewsAvailable } from "../../views/native-vm";
import { InlineViewBody } from "../../views/ViewSurface";
import { AssistantMarkdown } from "../AssistantMarkdown";
import { DocumentPill } from "../evidence/MessageEvidenceStrip";

// Stella's first message: two short lines, then a taste of what Stella does drawn right
// in the bubble (the welcome demos, as the current phone app). Where views can't run, the
// Meet Stella guide sits under the lines as a document that opens in the viewer.

export const meetStellaGuideArtifact = (
  conversationId: string,
): ChatArtifact => ({
  id: `welcome:${MEET_STELLA_GUIDE_SLUG}`,
  conversationId,
  payload: {
    kind: "canvas-html",
    filePath: MEET_STELLA_GUIDE_PATH,
    slug: MEET_STELLA_GUIDE_SLUG,
    title: MEET_STELLA_GUIDE_TITLE,
    createdAt: 0,
  },
});

function InlineGuide({ resting }: { resting: boolean }) {
  const source = useMeetStellaWelcomeSource(resting);
  return (
    <View style={styles.inline}>
      <InlineViewBody
        filePath={
          resting
            ? MEET_STELLA_WELCOME_RESTING_VIEW_PATH
            : MEET_STELLA_WELCOME_VIEW_PATH
        }
        title={MEET_STELLA_GUIDE_TITLE}
        source={source}
      />
    </View>
  );
}

export const WelcomeMessage = memo(function WelcomeMessage({
  colors,
  fill,
  resting = false,
  inline = true,
  onOpenGuide,
}: {
  colors: Colors;
  fill: boolean;
  /** The chat already moved on: the demos rest on their first scene instead of playing. */
  resting?: boolean;
  /** Draw the demos in the bubble (off for a menu's copy of the row). */
  inline?: boolean;
  onOpenGuide?: () => void;
}) {
  const t = useT();
  const text = [t("app.chat.welcome.intro"), t("app.chat.welcome.ask")].join(
    "\n\n",
  );
  const drawn = inline && viewsAvailable();
  return (
    <View style={(fill || drawn) && styles.fill} testID="welcome-message">
      <AssistantMarkdown text={text} colors={colors} fill={fill || drawn} />
      {drawn ? (
        <InlineGuide resting={resting} />
      ) : (
        <View style={styles.pills}>
          <DocumentPill
            icon="file-text"
            title={MEET_STELLA_GUIDE_TITLE}
            accessibilityLabel={`Open ${MEET_STELLA_GUIDE_TITLE}`}
            colors={colors}
            onPress={onOpenGuide}
          />
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { alignSelf: "stretch" },
  inline: { alignSelf: "stretch", marginTop: 10, marginBottom: 4 },
  // The bottom margin matches the documents strip under any message.
  pills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 8,
    marginBottom: 12,
  },
});
