import { useEffect, useState } from "react";
import type { SocialInvite } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, Icons } from "../../../kit";
import { useTokens } from "../../../theme";
import { socialCall } from "../social-source";
import { inviteIsLive, useInviteText } from "./InviteDialog";
import { BODY, CopyField, ErrorLine, FieldLabel, useAction } from "./team-ui";

/** A group's invite link, for its owner: make one, copy it, turn it off. */
export function GroupLink({ conversationId }: { conversationId: string }) {
  const t = useT();
  const tk = useTokens();
  const describe = useInviteText();
  const [link, setLink] = useState<SocialInvite | null | undefined>(undefined);
  const { busy, error, run } = useAction();
  useEffect(() => {
    let live = true;
    void socialCall("social.invites", { groupId: conversationId }).then(
      (result) => live && setLink(result.invites.find((invite) => inviteIsLive(invite)) ?? null),
      () => live && setLink(null),
    );
    return () => {
      live = false;
    };
  }, [conversationId]);
  const make = () => void run("make", async () => setLink(await socialCall("social.createInvite", { groupId: conversationId, expiresInMs: 7 * 24 * 60 * 60_000 })));
  const turnOff = () =>
    void run("off", async () => {
      if (!link) return;
      await socialCall("social.revokeInvite", { groupId: conversationId, code: link.code });
      setLink(null);
    });
  return (
    <col w="full" px={24} pb={14} gap={8}>
      <FieldLabel>{t("messages.team.invite.link")}</FieldLabel>
      {link ? (
        <>
          <CopyField id="messages-group-link-copy" value={link.url} />
          <row w="full" align="center" justify="between" gap={8}>
            <text {...BODY} color={tk.c.textWeak} shrink minW={0} nowrap truncate>
              {describe(link)}
            </text>
            <Button id="messages-group-link-off" variant="ghost" size="sm" busy={busy === "off"} onPress={turnOff}>
              {t("messages.team.group.linkOff")}
            </Button>
          </row>
        </>
      ) : (
        <row w="full" align="center" justify="between" gap={8}>
          <text {...BODY} color={tk.c.textWeak} shrink minW={0}>
            {t("messages.team.group.linkHint")}
          </text>
          <Button id="messages-group-link-make" size="sm" icon={Icons.stella.Link} disabled={link === undefined} busy={busy === "make"} onPress={make}>
            {t("messages.team.group.linkMake")}
          </Button>
        </row>
      )}
      <ErrorLine error={error} />
    </col>
  );
}