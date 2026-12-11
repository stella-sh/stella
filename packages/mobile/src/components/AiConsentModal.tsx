import { useMemo } from "react";
import { Linking, Modal, Pressable, StyleSheet, View } from "react-native";
import { Text } from "./Text";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { env } from "../config/env";
import type { AiConsentRoute } from "../lib/ai-consent";
import { isSelfHostedLaunch } from "../lib/server-registry";
import { type Colors } from "../theme/colors";
import { useColors } from "../theme/theme-context";
import { fonts } from "../theme/fonts";

// The AI data-sharing ask (App Review 5.1.1(i)/5.1.2(i)) as a short sheet from the bottom: what is
// sent, who receives it, the Privacy Policy, and an explicit Continue. "Not now" (or a tap outside)
// sends nothing. The full disclosure lives in the Privacy Policy.

const TITLE = "Stella uses AI to reply";
const BODY = isSelfHostedLaunch
  ? "Your messages, files and voice audio go only to your own server and the AI providers set up on it, never to Stella's cloud."
  : "Your messages, files and voice audio go through Stella's cloud or your paired computer to the AI providers you use, like OpenAI, Anthropic and Google, or any you connect.";
const COMPUTER_BODY =
  "Your messages and files go straight to your paired computer, not Stella's cloud, then to the AI providers its Stella uses, like OpenAI, Anthropic and Google.";

type Props = {
  visible: boolean;
  /** Where the waiting content goes: a paired computer's chat names that computer. */
  route?: AiConsentRoute;
  onAccept: () => void;
  onDecline: () => void;
};

export function AiConsentModal({ visible, route = "cloud", onAccept, onDecline }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => makeStyles(colors), [colors]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onDecline}
      statusBarTranslucent
    >
      <Pressable
        style={styles.scrim}
        onPress={onDecline}
        accessibilityLabel="Not now"
        importantForAccessibility="no"
      />
      <View
        style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        accessibilityViewIsModal
        testID="ai-consent-sheet"
      >
        <Text style={styles.title} accessibilityRole="header">
          {TITLE}
        </Text>
        <Text style={styles.body}>{route === "computer" ? COMPUTER_BODY : BODY}</Text>
        <Text style={styles.note}>
          {isSelfHostedLaunch || route === "computer" ? null : "You can also self-host. "}
          <Text
            style={styles.link}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(`${env.siteUrl}/privacy`)}
          >
            Privacy Policy
          </Text>
        </Text>

        <View style={styles.actions}>
          <Pressable
            onPress={onAccept}
            accessibilityRole="button"
            accessibilityLabel="Continue"
            accessibilityHint="Agrees to sharing data with the AI services described above"
            testID="ai-consent-accept"
            style={({ pressed }) => [
              styles.acceptButton,
              pressed && styles.acceptButtonPressed,
            ]}
          >
            <Text style={styles.acceptText}>Continue</Text>
          </Pressable>
          <Pressable
            onPress={onDecline}
            accessibilityRole="button"
            accessibilityLabel="Not now"
            accessibilityHint="Closes this without sending anything"
            testID="ai-consent-decline"
            style={styles.declineButton}
          >
            <Text style={styles.declineText}>Not now</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    scrim: {
      flex: 1,
    },
    sheet: {
      backgroundColor: colors.background,
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopLeftRadius: 22,
      borderTopRightRadius: 22,
      paddingHorizontal: 24,
      paddingTop: 28,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.12,
      shadowRadius: 24,
      elevation: 16,
    },
    title: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: 20,
      letterSpacing: -0.45,
      lineHeight: 26,
    },
    body: {
      color: colors.text,
      fontFamily: fonts.sans.regular,
      fontSize: 16,
      letterSpacing: -0.15,
      lineHeight: 23,
      marginTop: 10,
    },
    note: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 14,
      lineHeight: 20,
      marginTop: 10,
    },
    link: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      textDecorationLine: "underline",
    },
    actions: {
      gap: 4,
      marginTop: 24,
    },
    acceptButton: {
      alignItems: "center",
      backgroundColor: colors.accent,
      borderRadius: 14,
      height: 52,
      justifyContent: "center",
    },
    acceptButtonPressed: {
      backgroundColor: colors.accentHover,
    },
    acceptText: {
      color: colors.accentForeground,
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
    },
    declineButton: {
      alignItems: "center",
      height: 46,
      justifyContent: "center",
    },
    declineText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 15,
    },
  } as const);
