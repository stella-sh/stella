import { useState } from "react";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogDescription, DialogHeader, DialogTitle, TextField } from "../../../kit";
import { useTokens } from "../../../theme";
import { messagesLinks } from "../messages-links";
import { messagesNav } from "../messages-nav";
import { socialCall, useActionClientId } from "../social-source";
import { teamAdmin } from "./team-admin";
import type { PreparedPicture } from "../profile/profile-picture";
import { DraftPicture, saveDraftPicture } from "./TeamPicture";
import { BODY, ErrorLine, FieldLabel, Hairline, useAction } from "./team-ui";

/** Make a new team, or join one with an invite link; the two share one dialog so either is a click away. */
export function CreateTeamDialog({ mode, code }: { mode: "create" | "join"; code?: string }) {
  const t = useT();
  const close = () => teamAdmin.close();
  return (
    <Dialog id="messages-team-create" open onOpenChange={(open) => !open && close()} size="sm" fit label={mode === "create" ? t("messages.team.create.title") : t("messages.team.join.title")}>
      <DialogHeader>
        <DialogTitle>{mode === "create" ? t("messages.team.create.title") : t("messages.team.join.title")}</DialogTitle>
        <DialogCloseButton id="messages-team-create-close" />
      </DialogHeader>
      {mode === "create" ? <CreateForm /> : <JoinForm initial={code ?? ""} />}
    </Dialog>
  );
}

function CreateForm() {
  const t = useT();
  const tk = useTokens();
  const [name, setName] = useState("");
  const [picture, setPicture] = useState<PreparedPicture | null>(null);
  const { busy, error, run } = useAction();
  const creating = useActionClientId();
  const trimmed = name.trim();
  const create = () => {
    if (!trimmed || busy) return;
    void run("create", async () => {
      const made = await creating.once((clientId) => socialCall("social.createCommunity", { name: trimmed, clientId }));
      await saveDraftPicture({ kind: "team", communityId: made.communityId, name: trimmed }, picture, t("messages.team.picture.failed"));
      messagesNav.select(made.conversationId);
      teamAdmin.open({ kind: "invite", communityId: made.communityId });
    });
  };
  return (
    <>
      <DialogDescription>{t("messages.team.create.body")}</DialogDescription>
      <col w="full" px={24} pb={20} gap={16}>
        <col w="full" gap={8}>
          <FieldLabel>{t("messages.team.create.name")}</FieldLabel>
          <row w="full" gap={8} align="center">
            <box pr={8}>
              <DraftPicture id="messages-team-create-picture" shape="team" seed="new-team" name={trimmed} picture={picture} onChange={setPicture} size={36} />
            </box>
            <col grow={1} minW={0}>
              <TextField id="messages-team-create-name" value={name} placeholder={t("messages.team.create.namePlaceholder")} label={t("messages.team.create.name")} hideLabel autoFocus maxLength={SOCIAL_LIMITS.titleMaxChars} onValueChange={setName} onSubmit={create} />
            </col>
          </row>
          <ErrorLine error={error} />
        </col>
        <row w="full" justify="end" gap={8}>
          <Button id="messages-team-create-cancel" size="lg" disabled={busy !== null} onPress={() => teamAdmin.close()}>
            {t("common.cancel")}
          </Button>
          <Button id="messages-team-create-submit" variant="primary" size="lg" disabled={!trimmed} busy={busy === "create"} onPress={create}>
            {t("messages.team.create.submit")}
          </Button>
        </row>
        <Hairline />
        <row w="full" align="center" justify="between" gap={8}>
          <text {...BODY} color={tk.c.textWeak} shrink>
            {t("messages.team.create.haveLink")}
          </text>
          <Button id="messages-team-create-to-join" variant="ghost" size="sm" onPress={() => teamAdmin.open({ kind: "join" })}>
            {t("messages.team.join.title")}
          </Button>
        </row>
      </col>
    </>
  );
}

function JoinForm({ initial }: { initial: string }) {
  const t = useT();
  const [code, setCode] = useState(initial);
  const value = code.trim();
  const next = () => {
    if (!value) return;
    teamAdmin.close();
    messagesLinks.openInvite(value);
  };
  return (
    <>
      <DialogDescription>{t("messages.team.join.body")}</DialogDescription>
      <col w="full" px={24} pb={20} gap={16}>
        <col w="full" gap={8}>
          <FieldLabel>{t("messages.team.join.link")}</FieldLabel>
          <TextField id="messages-team-join-code" value={code} placeholder={t("messages.team.join.linkPlaceholder")} label={t("messages.team.join.link")} hideLabel autoFocus onValueChange={setCode} onSubmit={next} />
        </col>
        <row w="full" justify="end" gap={8}>
          <Button id="messages-team-join-back" size="lg" onPress={() => teamAdmin.open({ kind: "create" })}>
            {t("messages.team.join.back")}
          </Button>
          <Button id="messages-team-join-submit" variant="primary" size="lg" disabled={!value} onPress={next}>
            {t("messages.team.join.continue")}
          </Button>
        </row>
      </col>
    </>
  );
}