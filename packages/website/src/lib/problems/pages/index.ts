import type { ProblemPage } from "../types";
import { AUDIO_PAGES } from "./audio";
import { CHATS_DATA_EXPORTS_PAGES } from "./chats-data-exports";
import { CONTACTS_CALENDAR_EMAIL_PAGES } from "./contacts-calendar-email";
import { WATCHES_PAGES } from "./watches";
import { APPS_PAGES } from "./apps";
import { DESIGN_PAGES } from "./design";
import { WEBSITES_PAGES } from "./websites";
import { GAME_SERVERS_PAGES } from "./game-servers";
import { STREAMING_PAGES } from "./streaming";
import { MAKE_GAMES_PAGES } from "./make-games";
import { SIDELOADING_PAGES } from "./sideloading";
import { DOWNLOADS_PAGES } from "./downloads";
import { PUBLISHING_PAGES } from "./publishing";
import { PRINTING_3D_PAGES } from "./3d-printing";
import { ETSY_CRICUT_PAGES } from "./etsy-cricut";
import { EBOOKS_PAGES } from "./ebooks";
import { PLANNING_PAGES } from "./planning";
import { MUSIC_LIBRARY_PAGES } from "./music-library";
import { EMULATION_PAGES } from "./emulation";
import { FILES_FOLDERS_PAGES } from "./files-folders";
import { GAME_MOD_PAGES } from "./game-mods";
import { LOCAL_AI_PAGES } from "./local-ai";
import { MONEY_HOUSEHOLD_PAGES } from "./money-household";
import { PC_CLEANUP_PAGES } from "./pc-cleanup";
import { PC_GAMING_PAGES } from "./pc-gaming";
import { HOBBIES_PAGES } from "./hobbies";
import { PHOTOS_FILES_PAGES } from "./photos-files";
import { REVERSE_ENGINEERING_PAGES } from "./reverse-engineering";
import { STUDY_PAGES } from "./study";
import { TORRENTING_PAGES } from "./torrenting";
import { VIDEO_PAGES } from "./video";
import { WEDDINGS_EVENTS_PAGES } from "./weddings-events";

export const ALL_PROBLEM_PAGES: ProblemPage[] = [
  ...GAME_MOD_PAGES,
  ...VIDEO_PAGES,
  ...APPS_PAGES,
  ...WEBSITES_PAGES,
  ...DESIGN_PAGES,
  ...WATCHES_PAGES,
  ...PC_CLEANUP_PAGES,
  ...PHOTOS_FILES_PAGES,
  ...AUDIO_PAGES,
  ...LOCAL_AI_PAGES,
  ...EMULATION_PAGES,
  ...PC_GAMING_PAGES,
  ...GAME_SERVERS_PAGES,
  ...STREAMING_PAGES,
  ...MAKE_GAMES_PAGES,
  ...SIDELOADING_PAGES,
  ...DOWNLOADS_PAGES,
  ...PUBLISHING_PAGES,
  ...PRINTING_3D_PAGES,
  ...ETSY_CRICUT_PAGES,
  ...EBOOKS_PAGES,
  ...PLANNING_PAGES,
  ...MUSIC_LIBRARY_PAGES,
  ...FILES_FOLDERS_PAGES,
  ...CONTACTS_CALENDAR_EMAIL_PAGES,
  ...STUDY_PAGES,
  ...WEDDINGS_EVENTS_PAGES,
  ...MONEY_HOUSEHOLD_PAGES,
  ...CHATS_DATA_EXPORTS_PAGES,
  ...HOBBIES_PAGES,
  ...TORRENTING_PAGES,
  ...REVERSE_ENGINEERING_PAGES,
];
