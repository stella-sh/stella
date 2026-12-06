import type { Metadata } from "next";
import { Landing } from "@/components/landing/landing";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: websiteOpenGraph("/"),
};

export default function Home() {
  return <Landing />;
}
