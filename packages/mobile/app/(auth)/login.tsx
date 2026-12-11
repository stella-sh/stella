import { useState, useEffect, useMemo, useRef } from "react";
import { StatusBar } from "expo-status-bar";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Text } from "../../src/components/Text";
import * as AppleAuthentication from "expo-apple-authentication";
import * as Crypto from "expo-crypto";
import { useRouter } from "expo-router";
import Svg, { Path } from "react-native-svg";
import { authClient } from "../../src/lib/auth-client";
import {
  generateClaimSecret,
  hashClaimSecret,
} from "../../src/lib/claim-secret";
import {
  isTransientRequestError,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";
import {
  MAX_TRACKED_SIGN_IN_ATTEMPTS,
  readSignInHandoffStart,
  signInAttemptDeadline,
  watchSignInAttempts,
  type SignInAttempt,
} from "@stella/contracts/auth-handoff";
import { steadyNow } from "@stella/contracts/server-clock";
import {
  createSignInAttemptId,
  signInHandoffIo,
} from "../../src/lib/sign-in-handoff-io";
import { env } from "../../src/config/env";
import { fetchWithinDeadline } from "../../src/lib/cloud-request";
import { userFacingError } from "../../src/lib/user-facing-error";
import { type Colors } from "../../src/theme/colors";
import { useColors, useTheme } from "../../src/theme/theme-context";
import { fadeHex } from "../../src/theme/oklch";
import { fonts } from "../../src/theme/fonts";
import { LegalSheet } from "../../src/components/LegalSheet";
import {
  enterMainShell,
  loadLastMainTabHref,
} from "../../src/lib/last-main-tab";
import { useT } from "../../src/i18n";
import { selfHostServersAvailable } from "../../src/lib/native-capabilities";
import { stellaP2pAvailable } from "../../src/lib/p2p/link";
import { SelfHostSheet } from "../../src/components/self-host/SelfHostSheet";
import { buildMagicLinkHeaders } from "../../src/lib/auth-integrity-headers";
import {
  integrityRejectionOf,
  requestWithAppIntegrity,
} from "../../src/lib/app-integrity";

type LegalDoc = "terms" | "privacy" | null;

const RESEND_GRACE_MS = 15_000;

type SubmitState =
  | { type: "idle" }
  | { type: "sending" }
  | { type: "google" }
  | { type: "apple" }
  | { type: "sent" }
  | { type: "verifying" }
  | { type: "error"; message: string };

type SocialSignInResult = {
  error?: {
    message?: string;
    statusText?: string;
  } | null;
};

type MagicLinkSendResult = {
  response: Response;
  body: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readMagicLinkSendError = (value: unknown): string | null =>
  isRecord(value) && typeof value.error === "string" && value.error.trim()
    ? value.error.trim()
    : null;

export default function LoginScreen() {
  const colors = useColors();
  const t = useT();
  const { isDark } = useTheme();
  const router = useRouter();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [email, setEmail] = useState("");
  const [submitState, setSubmitState] = useState<SubmitState>({ type: "idle" });
  const [activeLegal, setActiveLegal] = useState<LegalDoc>(null);
  const [selfHostOpen, setSelfHostOpen] = useState(false);
  // Every attempt this screen still waits on. A resend adds one and keeps the earlier ones, so
  // whichever emailed link the person opens signs the app in.
  const attemptsRef = useRef<SignInAttempt[]>([]);
  const [watchGeneration, setWatchGeneration] = useState(0);
  const watchingRef = useRef(false);
  const submitTypeRef = useRef(submitState.type);
  submitTypeRef.current = submitState.type;

  const dropAttempt = (requestId: string) => {
    attemptsRef.current = attemptsRef.current.filter(
      (attempt) => attempt.requestId !== requestId,
    );
  };

  const trackAttempt = (attempt: SignInAttempt) => {
    attemptsRef.current = [...attemptsRef.current, attempt].slice(
      -MAX_TRACKED_SIGN_IN_ATTEMPTS,
    );
    if (!watchingRef.current) setWatchGeneration((value) => value + 1);
  };
  const loginScrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    const subscription = Keyboard.addListener("keyboardDidShow", () => {
      loginScrollRef.current?.scrollToEnd({ animated: true });
    });
    return () => subscription.remove();
  }, []);
  const [canResend, setCanResend] = useState(false);

  const sendMagicLink = async () => {
    const trimmed = email.trim();
    if (!trimmed) {
      setSubmitState({
        type: "error",
        message: t("mobile.login.enterEmail"),
      });
      return;
    }

    setSubmitState({ type: "sending" });

    let attemptId: string | null = null;
    try {
      const claimSecret = generateClaimSecret();
      const claimHash = await hashClaimSecret(claimSecret);
      const newAttemptId = createSignInAttemptId();
      attemptId = newAttemptId;
      // Watched from before the request goes out: if the reply is lost, the email may still
      // arrive and its link still finishes here.
      trackAttempt({
        requestId: newAttemptId,
        claimSecret,
        deadline: signInAttemptDeadline({}, steadyNow()),
        unconfirmed: true,
      });
      const { response, body } =
        await requestWithAppIntegrity<MagicLinkSendResult>({
          purpose: "magic-link",
          request: async (proof) => {
            const response = await fetchWithinDeadline(
              `${env.backendUrl}/api/auth/link/send`,
              {
                method: "POST",
                headers: buildMagicLinkHeaders(proof),
                body: JSON.stringify({
                  email: trimmed,
                  claimHash,
                  attemptId: newAttemptId,
                }),
              },
              {
                label: "Sending your sign-in link",
                timeoutMs: REQUEST_BUDGET_MS.call,
              },
            );
            return {
              response,
              body: await response.json().catch(() => null),
            };
          },
          isAccepted: (result) => result.response.ok,
          integrityRejection: (result) => integrityRejectionOf(result.body),
        });
      const started = readSignInHandoffStart(body);
      if (!response.ok || !started) {
        dropAttempt(newAttemptId);
        throw new Error(
          readMagicLinkSendError(body) || t("mobile.login.sendFailed"),
        );
      }
      const deadline = signInAttemptDeadline(started, steadyNow());
      attemptsRef.current = attemptsRef.current.map((tracked) =>
        tracked.requestId === newAttemptId
          ? { requestId: started.requestId, claimSecret, deadline }
          : tracked,
      );
      setSubmitState({ type: "sent" });
    } catch (error) {
      if (attemptId && !isTransientRequestError(error)) dropAttempt(attemptId);
      setSubmitState({ type: "error", message: userFacingError(error) });
    }
  };

  const signInWithGoogle = async () => {
    setSubmitState({ type: "google" });

    try {
      const result = (await authClient.signIn.social({
        provider: "google",
        callbackURL: "/chat",
      })) as SocialSignInResult | undefined;

      if (result?.error) {
        setSubmitState({
          type: "error",
          message:
            result.error.message ||
            result.error.statusText ||
            t("mobile.login.googleStartFailed"),
        });
        return;
      }

      enterMainShell(router, await loadLastMainTabHref());
    } catch (error) {
      setSubmitState({ type: "error", message: userFacingError(error) });
    }
  };

  const signInWithApple = async () => {
    setSubmitState({ type: "apple" });

    try {
      if (Platform.OS === "ios") {
        const rawNonce = Crypto.randomUUID();
        const hashedNonce = await Crypto.digestStringAsync(
          Crypto.CryptoDigestAlgorithm.SHA256,
          rawNonce,
        );

        const credential = await AppleAuthentication.signInAsync({
          requestedScopes: [
            AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
            AppleAuthentication.AppleAuthenticationScope.EMAIL,
          ],
          nonce: hashedNonce,
        });

        if (!credential.identityToken) {
          setSubmitState({
            type: "error",
            message: t("mobile.login.appleNoToken"),
          });
          return;
        }

        const result = (await authClient.signIn.social({
          provider: "apple",
          idToken: {
            token: credential.identityToken,
            nonce: hashedNonce,
          },
        })) as SocialSignInResult | undefined;

        if (result?.error) {
          setSubmitState({
            type: "error",
            message:
              result.error.message ||
              result.error.statusText ||
              t("mobile.login.appleCompleteFailed"),
          });
          return;
        }

        enterMainShell(router, await loadLastMainTabHref());
        return;
      }

      const result = (await authClient.signIn.social({
        provider: "apple",
        callbackURL: "/chat",
      })) as SocialSignInResult | undefined;

      if (result?.error) {
        setSubmitState({
          type: "error",
          message:
            result.error.message ||
            result.error.statusText ||
            t("mobile.login.appleStartFailed"),
        });
        return;
      }

      enterMainShell(router, await loadLastMainTabHref());
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "ERR_REQUEST_CANCELED"
      ) {
        setSubmitState({ type: "idle" });
        return;
      }
      setSubmitState({ type: "error", message: userFacingError(error) });
    }
  };

  useEffect(() => {
    if (submitState.type !== "sent") {
      setCanResend(false);
      return;
    }
    setCanResend(false);
    const id = setTimeout(() => setCanResend(true), RESEND_GRACE_MS);
    return () => clearTimeout(id);
  }, [submitState]);

  const editEmail = () => {
    setSubmitState({ type: "idle" });
  };

  useEffect(() => {
    if (watchGeneration === 0 || attemptsRef.current.length === 0) return;
    const controller = new AbortController();
    const { io, dispose } = signInHandoffIo();
    watchingRef.current = true;

    const watch = async () => {
      const outcome = await watchSignInAttempts({
        io,
        backendUrl: env.backendUrl,
        attempts: () => attemptsRef.current,
        dropAttempt: (requestId) => {
          attemptsRef.current = attemptsRef.current.filter(
            (attempt) => attempt.requestId !== requestId,
          );
        },
        signal: controller.signal,
      });
      watchingRef.current = false;
      if (controller.signal.aborted || outcome.kind === "canceled") return;
      attemptsRef.current = [];
      if (outcome.kind === "token") {
        setSubmitState({ type: "verifying" });
        try {
          await authClient.adoptSessionToken(outcome.token);
        } catch {
          setSubmitState({
            type: "error",
            message: t("mobile.login.finishFailed"),
          });
        }
        return;
      }
      // Attempts can outlive what the screen shows (a send that failed, an address edited since);
      // only a screen still waiting on them hears that they ended.
      if (submitTypeRef.current !== "sent") return;
      setSubmitState({
        type: "error",
        message:
          outcome.kind === "expired"
            ? t("mobile.login.linkExpired")
            : t("mobile.login.finishFailed"),
      });
    };

    void watch();
    return () => {
      controller.abort();
      watchingRef.current = false;
      dispose();
    };
  }, [watchGeneration, t]);

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style={isDark ? "light" : "dark"} />
      <KeyboardAvoidingView
        style={styles.keyboardAvoid}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          ref={loginScrollRef}
          contentContainerStyle={styles.loginContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={false}
        >
          <Pressable
            style={styles.hero}
            onPress={Keyboard.dismiss}
            accessible={false}
          >
            <Text
              style={styles.title}
              maxFontSizeMultiplier={1.2}
              accessibilityRole="header"
            >
              {t("mobile.login.heroTitle")}
            </Text>
            <Text style={styles.body}>{t("mobile.login.heroBody")}</Text>
          </Pressable>

          <View style={styles.formArea}>
            {Platform.OS === "ios" ? (
              <Pressable
                onPress={() => {
                  void signInWithApple();
                }}
                disabled={
                  submitState.type === "apple" ||
                  submitState.type === "google" ||
                  submitState.type === "sending" ||
                  submitState.type === "verifying"
                }
                accessibilityRole="button"
                accessibilityLabel={
                  submitState.type === "apple"
                    ? t("mobile.login.openingApple")
                    : t("mobile.login.continueWithApple")
                }
                accessibilityState={{ busy: submitState.type === "apple" }}
                testID="login-apple"
                style={({ pressed }) => [
                  styles.socialButton,
                  styles.appleButton,
                  // On a dark screen Sign in with Apple is the white button (Apple's guidelines); black would vanish.
                  isDark ? styles.appleButtonOnDark : null,
                  pressed ? styles.socialButtonPressed : null,
                  submitState.type === "apple"
                    ? styles.primaryButtonDisabled
                    : null,
                ]}
              >
                <AppleIcon color={isDark ? "#000000" : "#FFFFFF"} />
                <Text
                  style={[
                    styles.appleButtonText,
                    isDark ? styles.appleButtonTextOnDark : null,
                  ]}
                >
                  {submitState.type === "apple"
                    ? t("mobile.login.openingApple")
                    : t("mobile.login.continueWithApple")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              onPress={() => {
                void signInWithGoogle();
              }}
              disabled={
                submitState.type === "apple" ||
                submitState.type === "google" ||
                submitState.type === "sending" ||
                submitState.type === "verifying"
              }
              accessibilityRole="button"
              accessibilityLabel={
                submitState.type === "google"
                  ? t("mobile.login.openingGoogle")
                  : t("mobile.login.continueWithGoogle")
              }
              accessibilityState={{ busy: submitState.type === "google" }}
              testID="login-google"
              style={({ pressed }) => [
                styles.socialButton,
                pressed ? styles.socialButtonPressed : null,
                submitState.type === "google"
                  ? styles.primaryButtonDisabled
                  : null,
              ]}
            >
              <GoogleIcon />
              <Text style={styles.googleButtonText}>
                {submitState.type === "google"
                  ? t("mobile.login.openingGoogle")
                  : t("mobile.login.continueWithGoogle")}
              </Text>
            </Pressable>

            <View style={styles.methodDivider}>
              <View style={styles.methodDividerLine} />
              <Text style={styles.methodDividerText}>
                {t("mobile.login.orUseEmail")}
              </Text>
              <View style={styles.methodDividerLine} />
            </View>

            <TextInput
              accessibilityLabel={t("mobile.login.emailPlaceholder")}
              testID="login-email"
              autoCapitalize="none"
              autoComplete="email"
              keyboardType="email-address"
              onChangeText={setEmail}
              placeholder={t("mobile.login.emailPlaceholder")}
              placeholderTextColor={fadeHex(colors.textMuted, 0.4)}
              style={styles.input}
              value={email}
            />

            <Pressable
              onPress={() => {
                void sendMagicLink();
              }}
              accessibilityRole="button"
              accessibilityLabel={
                submitState.type === "sending"
                  ? t("mobile.login.sending")
                  : submitState.type === "verifying"
                    ? t("mobile.login.signingIn")
                    : t("mobile.common.continue")
              }
              accessibilityState={{
                busy:
                  submitState.type === "sending" ||
                  submitState.type === "verifying",
              }}
              testID="login-continue"
              disabled={
                submitState.type === "sending" ||
                submitState.type === "sent" ||
                submitState.type === "verifying"
              }
              style={({ pressed }) => [
                styles.primaryButton,
                pressed ? styles.primaryButtonPressed : null,
                submitState.type !== "idle" && submitState.type !== "error"
                  ? styles.primaryButtonDisabled
                  : null,
              ]}
            >
              <Text style={styles.primaryButtonText}>
                {submitState.type === "sending"
                  ? t("mobile.login.sending")
                  : submitState.type === "verifying"
                    ? t("mobile.login.signingIn")
                    : t("mobile.common.continue")}
              </Text>
            </Pressable>

            {submitState.type === "sent" ? (
              <View style={styles.sentBlock}>
                <Text style={styles.successText}>
                  {t("mobile.login.checkInbox")}
                </Text>
                <View style={styles.sentActions}>
                  <Pressable
                    onPress={editEmail}
                    accessibilityRole="button"
                    accessibilityLabel={t("mobile.login.useDifferentEmail")}
                    style={({ pressed }) => [
                      styles.inlineLink,
                      pressed && styles.inlineLinkPressed,
                    ]}
                  >
                    <Text style={styles.inlineLinkText}>
                      {t("mobile.login.useDifferentEmail")}
                    </Text>
                  </Pressable>
                  {canResend ? (
                    <Pressable
                      onPress={() => void sendMagicLink()}
                      accessibilityRole="button"
                      accessibilityLabel={t("mobile.login.resendLabel")}
                      style={({ pressed }) => [
                        styles.inlineLink,
                        pressed && styles.inlineLinkPressed,
                      ]}
                    >
                      <Text style={styles.inlineLinkText}>
                        {t("mobile.login.resend")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}

            {submitState.type === "error" ? (
              <Text style={styles.errorText} accessibilityLiveRegion="polite">
                {submitState.message}
              </Text>
            ) : null}

            <Text style={styles.legalFooter}>
              {t("mobile.login.legalPrefix")}
              <Text
                style={styles.legalLink}
                accessibilityRole="link"
                onPress={() => setActiveLegal("terms")}
              >
                {t("mobile.login.legalTerms")}
              </Text>
              {t("mobile.login.legalConjunction")}
              <Text
                style={styles.legalLink}
                accessibilityRole="link"
                onPress={() => setActiveLegal("privacy")}
              >
                {t("mobile.login.legalPrivacy")}
              </Text>
              {t("mobile.login.legalSuffix")}
            </Text>

            {stellaP2pAvailable || selfHostServersAvailable ? (
              <Pressable
                onPress={() => setSelfHostOpen(true)}
                accessibilityRole="button"
                accessibilityLabel={t("mobile.selfHost.entry")}
                testID="login-self-host"
                hitSlop={8}
                style={({ pressed }) => [
                  styles.serverLink,
                  pressed && styles.inlineLinkPressed,
                ]}
              >
                <Text style={styles.serverLinkText}>
                  {t("mobile.selfHost.entry")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <LegalSheet document={activeLegal} onClose={() => setActiveLegal(null)} />
      <SelfHostSheet
        visible={selfHostOpen}
        onClose={() => setSelfHostOpen(false)}
        onPairDesktop={
          stellaP2pAvailable
            ? () => {
                setSelfHostOpen(false);
                router.push("/p2p");
              }
            : null
        }
        onSelfHostedServer={
          selfHostServersAvailable
            ? () => {
                setSelfHostOpen(false);
                router.push("/connect-server");
              }
            : null
        }
      />
    </SafeAreaView>
  );
}

function AppleIcon({ color }: { color: string }) {
  return (
    <Svg width={18} height={18} viewBox="0 0 18 18">
      <Path
        fill={color}
        d="M14.38 9.55c-.02-2.08 1.7-3.09 1.78-3.14-.97-1.42-2.48-1.61-3.01-1.63-1.27-.13-2.5.75-3.14.75-.65 0-1.64-.73-2.7-.71-1.38.02-2.67.82-3.38 2.08-1.46 2.53-.37 6.25 1.03 8.3.7 1 1.52 2.12 2.6 2.08 1.05-.04 1.44-.67 2.7-.67s1.62.67 2.72.65c1.13-.02 1.85-1.01 2.52-2.03.8-1.15 1.13-2.28 1.14-2.34-.03-.01-2.24-.86-2.26-3.34ZM12.32 3.43c.56-.7.94-1.65.84-2.61-.82.04-1.85.57-2.43 1.25-.52.61-.99 1.6-.87 2.52.93.07 1.88-.47 2.46-1.16Z"
      />
    </Svg>
  );
}

function GoogleIcon() {
  return (
    <Svg width={18} height={18} viewBox="0 0 18 18">
      <Path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.91c1.7-1.57 2.69-3.89 2.69-6.62Z"
      />
      <Path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.95-2.18l-2.91-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.71H.96v2.33A9 9 0 0 0 9 18Z"
      />
      <Path
        fill="#FBBC05"
        d="M3.97 10.71A5.41 5.41 0 0 1 3.69 9c0-.59.1-1.16.28-1.71V4.96H.96A9 9 0 0 0 0 9c0 1.45.35 2.82.96 4.04l3.01-2.33Z"
      />
      <Path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.42 0 9 0A9 9 0 0 0 .96 4.96l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"
      />
    </Svg>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
      paddingHorizontal: 28,
    },
    keyboardAvoid: {
      flex: 1,
    },
    loginContent: {
      flexGrow: 1,
      justifyContent: "space-between",
    },
    hero: {
      flexGrow: 1,
      flexShrink: 0,
      minHeight: 220,
      paddingVertical: 24,
      justifyContent: "center",
      gap: 14,
    },
    title: {
      color: colors.text,
      fontFamily: fonts.display.semiBold,
      fontSize: 36,
      letterSpacing: -2,
      lineHeight: 42,
    },
    body: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 17,
      letterSpacing: -0.3,
      lineHeight: 24,
      marginTop: 2,
    },
    formArea: {
      gap: 12,
      paddingBottom: 16,
    },
    socialButton: {
      alignItems: "center",
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: 14,
      borderWidth: 1,
      flexDirection: "row",
      gap: 10,
      justifyContent: "center",
      paddingVertical: 16,
    },
    socialButtonPressed: {
      backgroundColor: fadeHex(colors.textMuted, 0.08),
    },
    appleButton: {
      backgroundColor: "#000000",
      borderColor: "#000000",
    },
    appleButtonOnDark: {
      backgroundColor: "#FFFFFF",
      borderColor: "#FFFFFF",
    },
    appleButtonTextOnDark: {
      color: "#000000",
    },
    appleButtonText: {
      color: "#FFFFFF",
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
    },
    googleButtonText: {
      color: colors.text,
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
    },
    methodDivider: {
      alignItems: "center",
      flexDirection: "row",
      gap: 10,
      paddingVertical: 2,
    },
    methodDividerLine: {
      backgroundColor: colors.border,
      flex: 1,
      height: 1,
    },
    methodDividerText: {
      color: colors.textMuted,
      fontFamily: fonts.mono.regular,
      fontSize: 11,
      letterSpacing: 0,
      textTransform: "uppercase",
    },
    input: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: 14,
      borderWidth: 1,
      color: colors.text,
      fontFamily: fonts.sans.regular,
      fontSize: 17,
      paddingHorizontal: 18,
      paddingVertical: 16,
    },
    primaryButton: {
      alignItems: "center",
      backgroundColor: colors.accent,
      borderRadius: 14,
      paddingVertical: 17,
    },
    primaryButtonPressed: {
      backgroundColor: colors.accentHover,
    },
    primaryButtonDisabled: {
      opacity: 0.6,
    },
    primaryButtonText: {
      color: colors.accentForeground,
      fontFamily: fonts.sans.semiBold,
      fontSize: 17,
      letterSpacing: -0.3,
    },
    sentBlock: {
      gap: 10,
    },
    sentActions: {
      flexDirection: "row",
      gap: 18,
      justifyContent: "center",
    },
    inlineLink: {
      paddingVertical: 4,
    },
    inlineLinkPressed: {
      opacity: 0.6,
    },
    inlineLinkText: {
      color: colors.accent,
      fontFamily: fonts.sans.medium,
      fontSize: 14,
      letterSpacing: -0.1,
    },
    successText: {
      color: colors.ok,
      fontFamily: fonts.sans.regular,
      fontSize: 15,
      lineHeight: 21,
      textAlign: "center",
    },
    errorText: {
      color: colors.danger,
      fontFamily: fonts.sans.regular,
      fontSize: 15,
      lineHeight: 21,
      textAlign: "center",
    },
    legalFooter: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12,
      lineHeight: 17,
      textAlign: "center",
      marginTop: 4,
    },
    legalLink: {
      textDecorationLine: "underline",
    },
    serverLink: {
      alignSelf: "center",
      marginTop: 8,
      paddingVertical: 6,
    },
    serverLinkText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 13,
    },
  } as const);
