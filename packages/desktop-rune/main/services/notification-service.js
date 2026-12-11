import { Notification } from "../../host/platform/index.ts";
const liveNotifications = new Set();
/** A click on a notification opens Stella's window (once it exists). */
const showStellaWindow = (context) => {
    if (!context.state.windowManager) {
        context.state.processRuntime.setManagedTimeout(() => {
            showStellaWindow(context);
        }, 250);
        return;
    }
    context.state.windowManager.showWindow();
};
export const showStellaNotification = (context, options) => {
    if (!Notification.isSupported())
        return false;
    const notification = new Notification(options);
    liveNotifications.add(notification);
    notification.on("click", () => showStellaWindow(context));
    notification.on("close", () => {
        liveNotifications.delete(notification);
    });
    notification.show();
    return true;
};
