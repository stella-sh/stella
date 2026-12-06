import { parentPort, workerData } from "node:worker_threads";
import { openCloudConversationCache, type CloudCacheRequest } from "./cloud-conversation-cache-handler.js";

const port = parentPort;
if (!port) throw new Error("Cloud cache worker requires a parent port.");
const answer = openCloudConversationCache(workerData.databasePath);
port.on("message", (request: CloudCacheRequest) => {
  port.postMessage(answer(request));
  if (request.operation === "close") port.close();
});