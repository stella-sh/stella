import type { Metadata } from "next";
import { PageShell } from "@/components/landing/page-shell";
import { detectPhonePlatform } from "@/lib/platform";
import { DownloadOptions } from "./download-options";
import d from "./download.module.css";

export const metadata: Metadata = {
  title: "Download",
  description:
    "Download Stella for Mac, Windows or Linux: the best way to use ChatGPT, Claude or Gemini on your computer, free with the plan you already pay for. iPhone and Android apps too.",
  alternates: { canonical: "/download" },
};

// Only the pending server render reads this hint. If the script is blocked, hydration still detects the platform.
const PHONE_LAYOUT_INIT = `try {
  const phone = (${detectPhonePlatform.toString()})(navigator.userAgent, navigator.maxTouchPoints);
  if (phone) document.documentElement.dataset.downloadPhone = phone;
} catch {}`;

export default function DownloadPage() {
  return (
    <PageShell getHref="#get" className={d.page}>
      <script dangerouslySetInnerHTML={{ __html: PHONE_LAYOUT_INIT }} />
      <DownloadOptions />
    </PageShell>
  );
}
