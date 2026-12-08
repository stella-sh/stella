import { useEffect, useMemo } from "react";
import { MEET_STELLA_GUIDE_VIEW_PATH } from "@stella/contracts/meet-stella-guide-view";
import { useMeetStellaGuideSource } from "./meet-stella-guide-source";
import { MEET_STELLA_GUIDE_SLUG, MEET_STELLA_GUIDE_TITLE } from "@stella/contracts/welcome-message";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { ViewTabContent } from "../../views/ViewTabContent";
import { closeMeetStellaGuide } from "./open-meet-stella-guide";

const offerMeetStellaGuide = (source: string) => {
  globalThis.stella.views?.offerMessages(
    [
      {
        toolEvents: [
          {
            type: "tool_result",
            timestamp: 1,
            payload: {
              toolName: "view",
              details: {
                filePath: MEET_STELLA_GUIDE_VIEW_PATH,
                slug: MEET_STELLA_GUIDE_SLUG,
                title: MEET_STELLA_GUIDE_TITLE,
                source,
                createdAt: 1,
              },
            },
          },
        ],
      },
    ],
    null,
  );
};

const useCloseOnGuideSend = () => {
  useEffect(() => {
    const onSend = (event: Event) => {
      const detail = (event as CustomEvent<StellaSendMessageDetail>).detail;
      if (!detail) return;
      const report = detail.onResult;
      detail.onResult = (accepted) => {
        if (detail.viewPath === MEET_STELLA_GUIDE_VIEW_PATH) closeMeetStellaGuide();
        report?.(accepted);
      };
    };
    window.addEventListener(STELLA_SEND_MESSAGE_EVENT, onSend);
    return () => window.removeEventListener(STELLA_SEND_MESSAGE_EVENT, onSend);
  }, []);
};

export default function MeetStellaGuideView() {
  const source = useMeetStellaGuideSource();
  useMemo(() => {
    offerMeetStellaGuide(source);
  }, [source]);
  useCloseOnGuideSend();
  return (
    <col id="meet-stella-guide" grow={1} minH={0}>
      <ViewTabContent filePath={MEET_STELLA_GUIDE_VIEW_PATH} shareable={false} />
    </col>
  );
}
