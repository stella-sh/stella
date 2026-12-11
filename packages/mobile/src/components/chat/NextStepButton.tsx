// A reply's next step: one line Stella suggests, drawn as a button under the reply that sends it.
import { memo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { Colors } from "../../theme/colors";
import { fonts } from "../../theme/fonts";
import { tapLight } from "../../lib/haptics";
import { sendNextStep, useIsLatestReply } from "../../lib/next-step";
import { mix } from "../../views/view-style";
import { Icon } from "../Icon";
import { Text } from "../Text";

export const NextStepButton = memo(function NextStepButton({
  text,
  colors,
  messageKey,
}: {
  text: string;
  colors: Colors;
  /** The reply it ends; shown only while that is the chat's latest reply. */
  messageKey: string | undefined;
}) {
  const latest = useIsLatestReply(messageKey);
  if (!latest) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      testID="reply-next-step"
      onPress={() => {
        tapLight();
        sendNextStep(text);
      }}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: mix(
            colors.accent,
            pressed ? 20 : 11,
            colors.background,
          ),
          borderColor: mix(colors.accent, 34, colors.background),
          transform: [{ scale: pressed ? 0.98 : 1 }],
        },
      ]}
    >
      <Text style={[styles.text, { color: colors.text }]}>{text}</Text>
      <View style={styles.icon}>
        <Icon name="arrow-up" size={15} color={colors.accent} />
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginTop: 2,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  text: {
    flex: 1,
    minWidth: 0,
    fontFamily: fonts.sans.medium,
    fontSize: 15,
    lineHeight: 20,
  },
  icon: { width: 18, alignItems: "center" },
});
