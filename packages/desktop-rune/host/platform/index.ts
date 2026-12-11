// The desktop platform the main services run on: windows, web contents, sessions, the tray,
// shortcuts, dialogs, clipboard and the rest, implemented on the Rune engine. The services
// import it directly; its names follow the Electron API they were written against, and its
// types are the implementation's own, so a call it doesn't support is a compile error.

import { app } from "./app";

export { app };
export type { PreventableEvent } from "./app";
export type App = typeof app;
export { BaseWindow, BrowserWindow, View, WebContentsView, type Rectangle, type WebPreferences, type WindowOpenDetails, type WindowOpenHandler, type WindowOpenResponse, type WindowOptions } from "./browser-window";
export { nativeImage, NativeImage } from "./native-image";
export { clipboard, ClipboardItem, dialog, globalShortcut, Menu, MenuItem, type MessageBoxOptions, nativeTheme, Notification, powerMonitor, powerSaveBlocker, shell, Tray } from "./native";
export { desktopCapturer, systemPreferences, utilityProcess } from "./misc";
export { safeStorage } from "./safe-storage";
export { screen, type Display } from "./screen";
export { net, protocol, session, Session, type Cookie, type StorageType } from "./session";
export { WebContents, webContents } from "./web-contents";
