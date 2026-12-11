"use client";

import { lazy, Suspense, useEffect, useState } from "react";
import { isBackendConfigured } from "@/lib/backend-url";
import { useAuthKey } from "@/lib/desktop-bridge-auth";
import { SignInButton } from "./sign-in-button";

const SiteHeaderAccountInner = lazy(() =>
  import("./site-header-account-inner").then((module) => ({
    default: module.SiteHeaderAccountInner,
  })),
);

export function SiteHeaderAccount() {
  const authKey = useAuthKey();
  const hasAuth = authKey >= 0;
  const [idleReady, setIdleReady] = useState(false);

  useEffect(() => {
    if (!hasAuth || idleReady) return;
    const requestIdle = window.requestIdleCallback;
    if (requestIdle) {
      const id = requestIdle(() => setIdleReady(true), { timeout: 1500 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(() => setIdleReady(true), 1);
    return () => window.clearTimeout(id);
  }, [hasAuth, idleReady]);

  if (!isBackendConfigured()) {
    return null;
  }
  return hasAuth && idleReady ? (
    <Suspense fallback={<SignInButton />}>
      <SiteHeaderAccountInner key={authKey} />
    </Suspense>
  ) : (
    <SignInButton />
  );
}
