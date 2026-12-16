// Keep this rescue path independent of cloud-builder (including its Node
// dependencies). Same exact-label lookup and ownership proof as gpu/vast.ts.
export type Credential = SecretsStoreSecret | string;

export async function token(credential: Credential) {
  const key = typeof credential === "string" ? credential : await credential.get();
  if (!key?.trim()) throw new Error("Missing Vast credential");
  return key.trim();
}

export const validId = (id: unknown): id is string =>
  typeof id === "string" && Number.isSafeInteger(Number(id)) && Number(id) > 0 && String(Number(id)) === id;

type Instance = { id: number; label: string };
type Page = { success: boolean; instances: Instance[]; next_token: string | null };

export async function reconcile(credential: Credential, attempt: string, instanceId?: string) {
  const label = `stella-gpu-proto-${attempt}`;
  const key = await token(credential);
  const request = (path: string, method: "GET" | "DELETE" = "GET") =>
    fetch(`https://console.vast.ai/api/${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: method === "DELETE" ? "{}" : undefined,
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
      cache: "no-store",
    });

  async function list() {
    const query = new URLSearchParams({
      select_filters: JSON.stringify({ label: { eq: label } }),
      select_cols: JSON.stringify(["id", "label"]),
    });
    const ids = new Set<string>();
    const seen = new Set<string>();
    for (;;) {
      const response = await request(`v1/instances/?${query}`);
      if (!response.ok) throw new Error("Vast list failed");
      const page = await response.json<Page>();
      if (page.success !== true || !Array.isArray(page.instances)) throw new Error("Invalid Vast list");
      for (const row of page.instances) {
        if (row.label !== label) continue;
        if (!Number.isSafeInteger(row.id) || row.id <= 0) throw new Error("Invalid Vast ID");
        ids.add(String(row.id));
      }
      if (page.next_token === null) return ids;
      if (!page.next_token || seen.has(page.next_token)) throw new Error("Incomplete Vast list");
      seen.add(page.next_token);
      query.set("after_token", page.next_token);
    }
  }

  async function exists(id: string) {
    const response = await request(`v0/instances/${id}/?owner=me`);
    if (response.status === 404) return false;
    if (!response.ok) throw new Error("Vast lookup failed");
    const { instances: row } = await response.json<{ instances: Instance | null }>();
    if (row === null) return false;
    if (row?.id !== Number(id) || row.label !== label) throw new Error("Vast ownership mismatch");
    return true;
  }

  // With a bound ID, attempt cleanup even when the list endpoint is down.
  // Before binding, a lost create response may leave only the attempt label.
  const ids = instanceId ? new Set([instanceId]) : await list();
  if (!ids.size) return;
  const deleted: string[] = [];
  for (const id of ids) {
    if (!(await exists(id))) continue;
    // The response can be lost or another guard may have won the race.
    // Only readback from both detail and list counts as confirmation.
    console.log("gpu_expiry_destroying", attempt, id);
    await request(`v0/instances/${id}/`, "DELETE").catch(() => undefined);
    if (await exists(id)) throw new Error("Vast deletion not confirmed");
    deleted.push(id);
  }
  if ((await list()).size) throw new Error("Vast attempt still visible");
  for (const id of deleted) console.log("gpu_expiry_destroyed", attempt, id);
}
