/** Which account a sign-in is for, null for a guest: as in runtime work-accounts.ts. */
export const accountOf = (token) => {
    try {
        const claims = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8"));
        return typeof claims.sub === "string" && claims.sub && claims.anon !== true ? claims.sub : null;
    }
    catch {
        return null;
    }
};
export const OTHER_ACCOUNT_MESSAGE = "This was started from another Stella account. Sign back in to that account to continue it.";
