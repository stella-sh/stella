import type { Metadata } from "next";
import { preconnect } from "react-dom";
import { landingFontVars } from "@/components/landing/fonts";
import { readBackendUrl } from "@/lib/backend-url";
import { SignInView } from "./sign-in-view";
import styles from "./sign-in.module.css";

export const metadata: Metadata = {
  title: "Sign In",
  description:
    "Sign in to Stella with Google or a magic link — no password needed.",
  alternates: { canonical: "/sign-in" },
  robots: {
    index: false,
    follow: false,
  },
};

export default function SignInPage() {
  const backend = readBackendUrl();
  if (backend) preconnect(backend, { crossOrigin: "anonymous" });
  return (
    <div
      className={`stella-page ${landingFontVars} ${styles.root}`}
      data-native-scroll=""
    >
      <SignInView />
    </div>
  );
}
