import { useState } from "react";
import type { SocialCommunity, SocialConversation } from "@stella/contracts/backend/social";
import { normalizeSocialChannelName, SOCIAL_CHANNEL_NAME_PATTERN, SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Switch, TextField } from "../../../kit";
import { radius, useTokens } from "../../../theme";
import { MessagesIcons } from "../icons";
import { messagesNav } from "../messages-nav";
import { socialCall, useActionClientId } from "../social-source";
import { teamAdmin } from "./team-admin";
import { useBrowseChannels } from "./team-data";
import { isGeneralChannel } from "./BrowseChannelsDialog";
import { BODY, ErrorLine, FieldLabel, NAME, useAction, useCardFill } from "./team-ui";

/** Make a channel, or rename one, change its topic or delete it. */
export function ChannelDialog({ team, conversationId }: { team: SocialCommunity; conversationId?: string }) {
  const t = useT();
  const channels = useBrowseChannels(conversationId ? team.id : null);
  const existing = conversationId ? (channels.data?.find((c) => c.id === conversationId) ?? team.channels.find((c) => c.id === conversationId) ?? null) : null;
  const title = existing ? t("messages.team.channel.editTitle", { name: existing.title }) : t("messages.team.channel.createTitle");
  if (conversationId && !existing) return null;
  return (
    <Dialog id="messages-team-channel" open onOpenChange={(open) => !open && teamAdmin.finish()} size="sm" fit label={title}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogCloseButton id="messages-team-channel-close" />
      </DialogHeader>
      <ChannelForm team={team} existing={existing} canDelete={Boolean(existing && channels.data && !isGeneralChannel(existing, channels.data))} />
    </Dialog>
  );
}

function ChannelForm({ team, existing, canDelete }: { team: SocialCommunity; existing: SocialConversation | null; canDelete: boolean }) {
  const t = useT();
  const tk = useTokens();
  const card = useCardFill();
  const [name, setName] = useState(existing?.title ?? "");
  const [topic, setTopic] = useState(existing?.topic ?? "");
  const [isPrivate, setPrivate] = useState(false);
  const { busy, error, run } = useAction();
  const creating = useActionClientId();
  const clean = normalizeSocialChannelName(name);
  const valid = SOCIAL_CHANNEL_NAME_PATTERN.test(clean);
  const changed = !existing || clean !== existing.title || topic.trim() !== existing.topic;
  const submit = () => {
    if (!valid || !changed || busy) return;
    void run("save", async () => {
      if (existing) {
        await socialCall("social.updateChannel", { conversationId: existing.id, ...(clean !== existing.title ? { name: clean } : {}), ...(topic.trim() !== existing.topic ? { topic: topic.trim() } : {}) });
        teamAdmin.finish();
        return;
      }
      const made = await creating.once((clientId) => socialCall("social.createChannel", { communityId: team.id, name: clean, ...(topic.trim() ? { topic: topic.trim() } : {}), private: isPrivate, clientId }));
      teamAdmin.close();
      messagesNav.select(made.conversationId);
    });
  };
  const remove = () => {
    if (!existing) return;
    teamAdmin.confirm({
      id: "messages-team-channel-delete",
      title: t("messages.team.channel.deleteTitle", { name: existing.title }),
      body: t("messages.team.channel.deleteBody"),
      confirmLabel: t("messages.team.channel.deleteConfirm"),
      run: async () => {
        await socialCall("social.deleteChannel", { conversationId: existing.id });
        teamAdmin.finish();
        if (messagesNav.get().conversationId === existing.id) messagesNav.select(team.channels.find((c) => c.id !== existing.id)?.id ?? null);
      },
    });
  };
  return (
    <col w="full" px={24} pb={20} gap={16}>
      <col w="full" gap={8}>
        <FieldLabel>{t("messages.team.channel.name")}</FieldLabel>
        <TextField id="messages-team-channel-name" value={name} placeholder={t("messages.team.channel.namePlaceholder")} label={t("messages.team.channel.name")} hideLabel icon={MessagesIcons.Hash} autoFocus maxLength={SOCIAL_LIMITS.channelNameMaxChars} onValueChange={setName} onSubmit={submit} />
        {name && clean !== name ? (
          <text {...BODY} color={valid ? tk.c.textWeak : tk.c.destructive}>
            {valid ? t("messages.team.channel.showsAs", { name: clean }) : t("messages.team.channel.nameRule")}
          </text>
        ) : null}
      </col>
      <col w="full" gap={8}>
        <FieldLabel
          trailing={
            <text {...BODY} color={tk.c.textWeaker}>
              {t("messages.team.optional")}
            </text>
          }
        >
          {t("messages.team.channel.topic")}
        </FieldLabel>
        <TextField id="messages-team-channel-topic" value={topic} placeholder={t("messages.team.channel.topicPlaceholder")} label={t("messages.team.channel.topic")} hideLabel multiline rows={2} maxLength={SOCIAL_LIMITS.channelTopicMaxChars} onValueChange={setTopic} />
      </col>
      {existing ? null : (
        <row w="full" gap={12} align="center" py={10} px={12} radius={radius.xl} fill={card}>
          <col grow={1} shrink minW={0} gap={2}>
            <text {...NAME} color={tk.c.textStrong}>
              {t("messages.team.channel.private")}
            </text>
            <text {...BODY} color={tk.c.textWeak}>
              {t("messages.team.channel.privateBody")}
            </text>
          </col>
          <Switch id="messages-team-channel-private" checked={isPrivate} label={t("messages.team.channel.private")} hideLabel onCheckedChange={setPrivate} />
        </row>
      )}
      {existing?.private ? (
        <text {...BODY} color={tk.c.textWeak}>
          {t("messages.team.channel.isPrivate")}
        </text>
      ) : null}
      <ErrorLine error={error} />
      <row w="full" gap={8} align="center">
        {canDelete ? (
          <Button id="messages-team-channel-delete" variant="danger" size="lg" disabled={busy !== null} onPress={remove}>
            {t("messages.team.channel.delete")}
          </Button>
        ) : null}
        <box grow={1} />
        <Button id="messages-team-channel-cancel" size="lg" disabled={busy !== null} onPress={() => teamAdmin.finish()}>
          {t("common.cancel")}
        </Button>
        <Button id="messages-team-channel-submit" variant="primary" size="lg" disabled={!valid || !changed} busy={busy === "save"} onPress={submit}>
          {existing ? t("messages.team.save") : t("messages.team.channel.create")}
        </Button>
      </row>
    </col>
  );
}