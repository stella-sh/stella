import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getMessages } from "@/i18n/server";
import { inviteCode, lookupInvite, visitorLocale, type ShownInvite } from "@/lib/invite";
import { hueOf, initialsOf } from "@/lib/invite-text";

const SIZE = { width: 1200, height: 630 };
const PICTURE_MAX_BYTES = 2_000_000;
const PICTURE_TIMEOUT_MS = 2500;
/**
 * Scripts next/og can't draw: it has no bidi and no shaping, so Arabic comes out as reversed
 * loose letters and Hebrew backwards, and Indic and Southeast Asian scripts lose their joins.
 * Words in these scripts never go into the picture.
 */
const UNDRAWABLE =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Thai}\p{Script=Lao}\p{Script=Tibetan}\p{Script=Myanmar}\p{Script=Khmer}]/u;

type Assets = { fetch: (request: Request | string) => Promise<Response> };

/** A file from public/: through the ASSETS binding on Cloudflare, from disk under `next dev`. */
const publicFile = async (file: string): Promise<ArrayBuffer> => {
  let assets: Assets | undefined;
  try {
    assets = (getCloudflareContext().env as { ASSETS?: Assets }).ASSETS;
  } catch {
    assets = undefined;
  }
  if (assets) {
    const response = await assets.fetch(`https://assets.local/${file}`);
    if (response.ok) return response.arrayBuffer();
  }
  const data = await readFile(path.join(process.cwd(), "public", file));
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
};

/** A picture as a data URL, or null when it can't be had quickly and safely (then initials show). */
const pictureData = async (url: string | null): Promise<string | null> => {
  if (!url) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PICTURE_TIMEOUT_MS) });
    const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!response.ok || !/^image\/(png|jpeg|gif|webp)$/.test(type)) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > PICTURE_MAX_BYTES) return null;
    return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return null;
  }
};

function Face({ name, seed, src, size, square }: { name: string; seed: string; src: string | null; size: number; square?: boolean }) {
  const radius = square ? Math.round(size * 0.28) : size / 2;
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element -- rendered by next/og, not the browser
    return <img src={src} width={size} height={size} alt="" style={{ width: size, height: size, borderRadius: radius, objectFit: "cover" }} />;
  }
  const text = square ? initialsOf(name).slice(0, 1) : initialsOf(name);
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: hueOf(seed),
        color: "#ffffff",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: Math.round(size * (square ? 0.44 : 0.38)),
        fontWeight: 800,
        letterSpacing: "-0.02em",
      }}
    >
      {text}
    </div>
  );
}

function GroupFace({ src, size }: { src: string | null; size: number }) {
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element -- rendered by next/og, not the browser
    return <img src={src} width={size} height={size} alt="" style={{ width: size, height: size, borderRadius: size / 2, objectFit: "cover" }} />;
  }
  const stroke = "rgba(10,10,13,0.45)";
  return (
    <div style={{ width: size, height: size, borderRadius: size / 2, background: "#eceef2", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <svg width={size * 0.48} height={size * 0.48} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
    </div>
  );
}

const untitledGroup = async (): Promise<string> => {
  const own = (await getMessages(await visitorLocale())).invite.untitledGroup;
  return UNDRAWABLE.test(own) ? (await getMessages("en")).invite.untitledGroup : own;
};

/** A name the picture can't draw gets Stella's own picture rather than a garbled one. */
const undrawable = (invite: ShownInvite): boolean =>
  UNDRAWABLE.test(invite.from.name) ||
  (invite.kind === "team" && UNDRAWABLE.test(invite.team.name)) ||
  (invite.kind === "group" && UNDRAWABLE.test(invite.group.title));

function MemberCount({ count }: { count: number }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
      <svg width={34} height={34} viewBox="0 0 24 24" fill="none" stroke="rgba(10,10,13,0.5)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
      {count.toLocaleString("en")}
    </div>
  );
}

/**
 * Link previews are fetched by the chat app's server, rarely in the reader's language, so the
 * picture carries no sentences: names, the member count as a figure, and stella.sh. The one
 * word it may need, an untitled group's "A group", comes in the visitor's language when that
 * language can be drawn.
 */
async function inviteImage(invite: ShownInvite) {
  const target = invite.kind === "team" ? invite.team : invite.kind === "group" ? invite.group : null;
  const [medium, heavy, logo, fromPicture, targetPicture] = await Promise.all([
    publicFile("og-fonts/MonaSans-Medium.ttf"),
    publicFile("og-fonts/MonaSans-ExtraBold.ttf"),
    publicFile("stella-logo.svg"),
    pictureData(invite.from.pictureUrl),
    pictureData(target?.pictureUrl ?? null),
  ]);
  const title = invite.kind === "friend" ? invite.from.name : invite.kind === "team" ? invite.team.name : invite.group.title || (await untitledGroup());
  const size = title.length > 34 ? 72 : title.length > 22 ? 92 : 112;
  const art = 168;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", padding: "56px 72px 52px", background: "#ffffff", color: "#0a0a0d", fontFamily: "Mona Sans" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 30, fontWeight: 800, letterSpacing: "-0.02em" }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- rendered by next/og, not the browser */}
          <img src={`data:image/svg+xml;base64,${Buffer.from(logo).toString("base64")}`} width={40} height={40} alt="" />
          Stella
        </div>
        <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 56 }}>
          <div style={{ position: "relative", display: "flex", width: art, height: art, flex: "none" }}>
            {invite.kind === "friend" ? (
              <Face name={invite.from.name} seed={invite.from.handle} src={fromPicture} size={art} />
            ) : invite.kind === "team" ? (
              <Face name={invite.team.name} seed={invite.team.name} src={targetPicture} size={art} square />
            ) : (
              <GroupFace src={targetPicture} size={art} />
            )}
            {invite.kind === "friend" ? null : (
              <div style={{ position: "absolute", right: -14, bottom: -14, display: "flex", padding: 6, borderRadius: 999, background: "#ffffff" }}>
                <Face name={invite.from.name} seed={invite.from.handle} src={fromPicture} size={64} />
              </div>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", fontSize: size, fontWeight: 800, lineHeight: 0.95, letterSpacing: "-0.055em" }}>{title}</div>
            <div style={{ display: "flex", marginTop: 22, fontSize: 32, fontWeight: 500, letterSpacing: "-0.015em", color: "rgba(10,10,13,0.5)" }}>{target ? <MemberCount count={target.memberCount} /> : `@${invite.from.handle}`}</div>
          </div>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-end",
            paddingTop: 20,
            borderTop: "1px solid rgba(10,10,13,0.14)",
            fontSize: 24,
            fontWeight: 500,
            letterSpacing: "-0.01em",
            color: "rgba(10,10,13,0.6)",
          }}
        >
          <span>{target ? `${invite.from.name} · @${invite.from.handle}` : ""}</span>
          <span style={{ color: "#4878db" }}>stella.sh</span>
        </div>
      </div>
    ),
    {
      ...SIZE,
      headers: { "Cache-Control": "private, max-age=300" },
      fonts: [
        { name: "Mona Sans", data: medium, weight: 500, style: "normal" },
        { name: "Mona Sans", data: heavy, weight: 800, style: "normal" },
      ],
    },
  );
}

/** The link-preview picture for stella.sh/i/<code>: only what the page shows. Anything else gets Stella's own. */
export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }): Promise<Response> {
  const code = inviteCode((await params).code);
  const result = code ? await lookupInvite(code) : null;
  if (result?.status !== "ok" || undrawable(result)) return Response.redirect(new URL("/og.png", request.url), 302);
  return inviteImage(result);
}