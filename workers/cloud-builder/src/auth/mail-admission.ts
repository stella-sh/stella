import { makeSignature } from "better-auth/crypto";
import { rateKeyForIp } from "../http/client-ip.js";

// A recipient or network shared by legacy clients retains headroom for proved mail.
// Count and insert in one D1 write: concurrent sends and different sign-in routes share the limits.
export const reserveAuthMail = async (
  db: D1Database, key: string, request: Request, email: string, deferred: boolean,
): Promise<boolean> => {
  const network = rateKeyForIp(request.headers.get("cf-connecting-ip")?.trim() || "unknown");
  const [recipientKey, networkKey] = await Promise.all([
    makeSignature(`auth-mail:recipient:${email.trim().toLowerCase()}`, key),
    makeSignature(`auth-mail:network:${network}`, key),
  ]);
  const now = Date.now();
  const result = await db.prepare(`INSERT INTO auth_mail_admissions(sent_at, recipient, network, deferred)
    SELECT ?1, ?2, ?3, ?4 WHERE
      (SELECT COUNT(*) FROM auth_mail_admissions WHERE recipient = ?2 AND sent_at > ?5) < 8 AND
      (SELECT COUNT(*) FROM auth_mail_admissions WHERE network = ?3 AND sent_at > ?5) < 60 AND
      (?4 = 0 OR (
        (SELECT COUNT(*) FROM auth_mail_admissions WHERE recipient = ?2 AND sent_at > ?5 AND deferred = 1) < 3 AND
        (SELECT COUNT(*) FROM auth_mail_admissions WHERE network = ?3 AND sent_at > ?5 AND deferred = 1) < 10 AND
        (SELECT COUNT(*) FROM auth_mail_admissions WHERE deferred = 1 AND sent_at > ?5) < 200 AND
        (SELECT COUNT(*) FROM auth_mail_admissions WHERE deferred = 1 AND sent_at > ?6) < 1000
      ))`).bind(now, recipientKey, networkKey, deferred ? 1 : 0, now - 3_600_000, now - 86_400_000).run();
  return result.meta.changes === 1;
};
