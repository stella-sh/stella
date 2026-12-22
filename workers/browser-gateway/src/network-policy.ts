import { getDomain } from "tldts";
import { GatewayError } from "./errors.js";
import { sha256Hex, stableJson } from "./protocol.js";

export const browserGuardrailDomains = (
  allowedOrigins: readonly string[],
): readonly string[] => {
  const domains = new Set<string>();
  for (const origin of allowedOrigins) {
    let hostname: string;
    try {
      hostname = new URL(origin).hostname;
    } catch {
      throw new GatewayError("navigation_denied", 403);
    }
    // The PSL private section covers github.io, vercel.app and other multi-tenant suffixes.
    const registrable = getDomain(hostname, { allowPrivateDomains: true });
    if (!registrable) {
      throw new GatewayError("navigation_denied", 403);
    }
    domains.add(registrable);
    domains.add(`*.${registrable}`);
  }
  return [...domains].sort();
};

export type BrowserNetworkPolicy = Readonly<{
  digest: string;
  guardrails?: Readonly<{ allowedDomains: string[] }>;
}>;

export const browserNetworkPolicy = async (
  allowedOrigins: readonly string[],
  signInOrigin?: string,
): Promise<BrowserNetworkPolicy> => {
  const allowedDomains = [
    ...browserGuardrailDomains(signInOrigin ? [signInOrigin] : allowedOrigins),
  ];
  return signInOrigin
    ? { digest: await sha256Hex(stableJson({ signInOrigin })) }
    : { digest: await sha256Hex(stableJson(allowedDomains)), guardrails: { allowedDomains } };
};
