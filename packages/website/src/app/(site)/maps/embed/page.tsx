import type { Metadata } from "next";
import { Suspense } from "react";
import { preconnect } from "react-dom";
import { MapsEmbedClient } from "./maps-embed-client";
import "./maps-embed.css";

export const metadata: Metadata = {
  title: "Map",
  robots: { index: false, follow: false },
};

export default function MapsEmbedPage() {
  preconnect("https://maps.googleapis.com");
  preconnect("https://maps.gstatic.com", { crossOrigin: "anonymous" });
  return (
    <div data-native-scroll="">
      <Suspense fallback={<div className="maps-embed-fallback" />}>
        <MapsEmbedClient />
      </Suspense>
    </div>
  );
}
