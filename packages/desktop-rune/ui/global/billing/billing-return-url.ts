/**
 * Where Stripe sends the browser after a checkout or the billing portal: stella.sh/billing, told
 * whether it started in the app or the web chat (`from`), so the page can point back there.
 */
export const getBillingReturnUrl = async (): Promise<string> => {
  let baseUrl = (import.meta.env.VITE_STELLA_WEB_URL as string | undefined)?.trim() || "https://stella.sh";
  try {
    const resolved = await window.desktop?.website?.getBaseUrl?.();
    if (resolved) baseUrl = resolved;
  } catch {}
  const url = new URL("/billing", baseUrl);
  url.searchParams.set("from", window.desktop ? "app" : "chat");
  return url.toString();
};
