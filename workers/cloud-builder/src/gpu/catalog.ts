import type { GpuOffer as PublicOffer } from "@stella/contracts/backend/gpu";
import type { GpuNeeds, GpuOffer, GpuProvider } from "./provider.js";
import { gpuCentsPerHour } from "./policy.js";
import { RunPodProvider } from "./runpod.js";
import { VastProvider } from "./vast.js";
import { GPU_GUARDS, settings } from "./settings.js";

export const providers = (env: Cloudflare.Env): Partial<Record<GpuOffer["provider"], GpuProvider>> => {
  const config = settings(env);
  return {
    ...(config?.runpod ? { runpod: new RunPodProvider(config.runpod) } : {}),
    ...(config?.vast ? { vast: new VastProvider(config.vast) } : {}),
  };
};

export const catalog = async (
  env: Cloudflare.Env,
  needs: GpuNeeds,
  paused: (provider: GpuOffer["provider"]) => boolean,
) => {
  const sources = Object.entries(providers(env)).filter(([provider]) => !paused(provider as GpuOffer["provider"]));
  const results = await Promise.allSettled(sources.map(([, provider]) => provider.offers(needs)));
  const unavailable = sources.filter((_, index) => results[index].status === "rejected").map(([name]) => name);
  const offers = results
    .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
    .sort((a, b) =>
      a.usdPerHour - b.usdPerHour ||
      Number(a.provider === "runpod") - Number(b.provider === "runpod") ||
      b.vramGb - a.vramGb,
    );
  return { offers, unavailable };
};

// Short-lived opaque quotes bind price, hardware and needs, including the
// checks to perform on boot. The caller never supplies a rate or provider ID.
export class Quotes {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS gpu_quotes (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL, price REAL NOT NULL, offer TEXT NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS gpu_quotes_expiry ON gpu_quotes(expires)");
  }
  prune() {
    this.sql.exec("DELETE FROM gpu_quotes WHERE expires <= ?", Date.now());
  }
  issue(owner: string, offer: GpuOffer): PublicOffer {
    const offerId = crypto.randomUUID();
    const centsPerHour = gpuCentsPerHour(offer.usdPerHour);
    this.sql.exec(
      "INSERT INTO gpu_quotes (id, owner, expires, price, offer) VALUES (?, ?, ?, ?, ?)",
      offerId,
      owner,
      Date.now() + GPU_GUARDS.quoteMs,
      centsPerHour,
      JSON.stringify(offer),
    );
    const { computeUsdPerHour: _compute, diskUsdPerHour: _disk, usdPerHour: _total, ...info } = offer;
    return { ...info, offerId, centsPerHour };
  }
  forOwner(owner: string, id: string) {
    const row = this.sql
      .exec<{
        price: number;
        offer: string;
      }>("SELECT price, offer FROM gpu_quotes WHERE id = ? AND owner = ? AND expires > ?", id, owner, Date.now())
      .toArray()[0];
    return row ? { offer: JSON.parse(row.offer) as GpuOffer, centsPerHour: row.price } : null;
  }
}
