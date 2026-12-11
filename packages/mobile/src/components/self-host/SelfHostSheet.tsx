import { useMemo } from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "../Text";
import { useT } from "../../i18n";
import { type Colors } from "../../theme/colors";
import { useColors } from "../../theme/theme-context";
import { fonts } from "../../theme/fonts";

// Sign-in's one way off Stella's cloud: the "Self-host" link at its foot opens this short sheet
// with the technical paths this build has, pairing with Stella on a computer (direct link, no
// account) and connecting a self-hosted server.

type Option = { id: string; title: string; detail: string; onPress: () => void };

export function SelfHostSheet({
  visible,
  onClose,
  onPairDesktop,
  onSelfHostedServer,
}: {
  visible: boolean;
  onClose: () => void;
  onPairDesktop: (() => void) | null;
  onSelfHostedServer: (() => void) | null;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const t = useT();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const options: Option[] = [
    ...(onPairDesktop
      ? [{ id: "self-host-pair", title: t("mobile.selfHost.pairTitle"), detail: t("mobile.selfHost.pairBody"), onPress: onPairDesktop }]
      : []),
    ...(onSelfHostedServer
      ? [{ id: "self-host-server", title: t("mobile.selfHost.serverTitle"), detail: t("mobile.selfHost.serverBody"), onPress: onSelfHostedServer }]
      : []),
  ];

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={styles.scrim} onPress={onClose} importantForAccessibility="no" />
      <View
        style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        accessibilityViewIsModal
        testID="self-host-sheet"
      >
        <Text style={styles.title} accessibilityRole="header">
          {t("mobile.selfHost.entry")}
        </Text>
        <View style={styles.options}>
          {options.map((option, index) => (
            <Pressable
              key={option.id}
              onPress={option.onPress}
              accessibilityRole="button"
              accessibilityLabel={option.title}
              accessibilityHint={option.detail}
              testID={option.id}
              style={({ pressed }) => [
                styles.option,
                index > 0 && styles.optionDivider,
                pressed && styles.optionPressed,
              ]}
            >
              <Text style={styles.optionTitle}>{option.title}</Text>
              <Text style={styles.optionDetail}>{option.detail}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.common.cancel")}
          testID="self-host-cancel"
          style={styles.cancel}
        >
          <Text style={styles.cancelText}>{t("mobile.common.cancel")}</Text>
        </Pressable>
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
    options: {
      marginTop: 12,
    },
    option: {
      gap: 4,
      paddingVertical: 16,
    },
    optionDivider: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    optionPressed: {
      opacity: 0.6,
    },
    optionTitle: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
      lineHeight: 22,
    },
    optionDetail: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 14,
      lineHeight: 20,
    },
    cancel: {
      alignItems: "center",
      height: 46,
      justifyContent: "center",
      marginTop: 12,
    },
    cancelText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 15,
    },
  } as const);
