// What the Files tab lists and shows from this phone itself: generated pictures (and their
// prompts), media jobs' saved results, pages, chat artifacts, saved outputs, Drive thumbnails,
// chat cards' pictures and the responses the app's HTTP cache kept (js/http-cache.ts). They are kept on the phone, not in the account, so they go whenever the
// account does: on leaving a server, on sign-out, and when another account signs in.
//
// Work for the account can still be under way when it goes (a media job's file downloading, a
// thumbnail being made). The account's generation moves first (device-files-generation), so that
// work writes, lists and shows nothing once it finishes, and removes what it had already written;
// then what is on the phone goes. The pictures the phone draws natively (a video's poster, Quick
// Look's page) are written by the app itself: `media.retire` stops them committing under the old
// account's token, and once it is answered the folders are swept of anything one committed before.
import { uiState } from "@/platform/ui-state";
import { forgetMediaOutputs } from "../../js/media-outputs";
import { forgetChatEvidence, sweepChatEvidence } from "../../js/chat-evidence";
import { forgetHttpCache } from "../../js/http-cache";
import { retireDeviceFiles, deviceFilesToken } from "../../../desktop-rune/ui/features/workspace-display/device-files-generation";
import { forgetGeneratedMediaItems } from "../../../desktop-rune/ui/shell/display/payload-to-tab-spec";
import { forgetCanvasHtmlItems } from "../../../desktop-rune/ui/shell/display/canvas-tab/canvas-items";
import { forgetArtifactFileEntries } from "../../../desktop-rune/ui/features/workspace-display/files-index";
import { forgetMaterializedMedia } from "../../../desktop-rune/ui/app/media/media-materializer-state";
import { forgetFileThumbnails, sweepFileThumbnails } from "../phone/pages/files/thumbnails";
import { forgetViewerPictures, sweepViewerPictures } from "../phone/viewer-pictures";
import { phoneRequest } from "../native/app";

export const forgetAccountFiles = (): void => {
  // The shared upgrade dialog uses the account email in its preference key.
  // It must not identify a former account on a shared phone.
  for (const key of uiState.keys()) {
    if (key.startsWith("stella-billing-last-seen-plan:")) uiState.removeItem(key);
  }
  const leaving = deviceFilesToken();
  retireDeviceFiles();
  forgetGeneratedMediaItems();
  forgetMaterializedMedia();
  forgetCanvasHtmlItems();
  forgetArtifactFileEntries();
  forgetMediaOutputs();
  forgetFileThumbnails();
  forgetViewerPictures();
  forgetChatEvidence();
  forgetHttpCache();
  void phoneRequest("media.retire", { token: leaving }).then(
    () => {
      sweepFileThumbnails();
      sweepViewerPictures();
      sweepChatEvidence();
    },
    () => undefined,
  );
};
