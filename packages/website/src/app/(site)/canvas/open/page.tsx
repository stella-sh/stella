import type { Metadata } from "next";
import { preconnect } from "react-dom";
import { readBackendUrl } from "@/lib/backend-url";
import { CanvasOpenView } from "./canvas-open-view";

export const metadata: Metadata = {
  title: "Open canvas",
  description: "Open a private Stella canvas you made.",
  robots: { index: false, follow: false },
};

export default function CanvasOpenPage() {
  const backend = readBackendUrl();
  if (backend) preconnect(backend, { crossOrigin: "anonymous" });
  return (
    <div className="stella-page" data-native-scroll="">
      <CanvasOpenView />
    </div>
  );
}
