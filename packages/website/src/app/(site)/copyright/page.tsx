import type { Metadata } from "next";
import { LegalDoc } from "@/components/landing/legal-doc";
import { COPYRIGHT_POLICY } from "@stella/contracts/legal-text";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: "Copyright and DMCA Policy",
  description:
    "How to send FROMYOU's designated Copyright Agent a DMCA notice or counter-notice about material on Stella, and how we respond.",
  alternates: { canonical: "/copyright" },
  openGraph: websiteOpenGraph("/copyright"),
};

export default function CopyrightPage() {
  return <LegalDoc title="Copyright and DMCA Policy" source={COPYRIGHT_POLICY} />;
}
