import { createHash } from "node:crypto";
import { renderAgentGpuClause, STELLA_PROMPT_SCHEMA_VERSION } from "@stella/contracts/stella-prompts";

import { STELLA_PROMPT_DEFAULTS } from "./defaults.generated.js";

// Older desktops don't evaluate inline agent clauses. Keep their manifest and
// checksums valid, without advertising a capability they cannot verify.
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const publication = (agentClauses: boolean) => {
  const prompts = STELLA_PROMPT_DEFAULTS.prompts.map(({ id, sha256, content }) => {
    const text = agentClauses ? content : renderAgentGpuClause(content, false);
    return { id, content: text, sha256: text === content ? sha256 : digest(text) };
  });
  const revision = agentClauses ? STELLA_PROMPT_DEFAULTS.revision : digest(
    prompts.map((prompt) => `${prompt.id}:${prompt.sha256}`).join("\n"),
  );
  return {
    etag: `"${revision}"`,
    body: JSON.stringify({
      schemaVersion: STELLA_PROMPT_SCHEMA_VERSION,
      revision,
      publishedAt: STELLA_PROMPT_DEFAULTS.publishedAt,
      prompts,
    }),
  };
};

const current = publication(true);
const legacy = publication(false);

export const stellaPromptsResponse = (request: Request): Response => {
  const { etag, body } = new URL(request.url).searchParams.get("agentClauses") === "1" ? current : legacy;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control":
      "public, max-age=60, s-maxage=300, stale-while-revalidate=300",
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
  };
  // Edge compression may weaken the ETag a client echoes back.
  if (request.headers.get("if-none-match")?.replace(/^W\//u, "") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
};
