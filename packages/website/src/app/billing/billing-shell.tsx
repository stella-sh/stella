import type { ReactNode } from "react";
import { preconnect } from "react-dom";
import { LandingFooter } from "@/components/landing/landing-footer";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { readBackendUrl } from "@/lib/backend-url";
import "./billing.css";

export function BillingShell({ children }: { children: ReactNode }) {
  const backend = readBackendUrl();
  if (backend) preconnect(backend, { crossOrigin: "anonymous" });
  return (
    <div
      className={`${l.root} ${landingFontVars} billing-page`}
      data-landing-root=""
      data-native-scroll=""
    >
      <div className="billing-chrome">
        <LandingHeader getHref="/#get" />
      </div>
      {children}
      <div className="billing-chrome">
        <LandingFooter />
      </div>
    </div>
  );
}
