import { startLocalApp } from "@hyperbot/local-app";
import { createChatApp } from "./server.js";

await startLocalApp("Hyperbot Chat", "HYPERBOT_CHAT", 8710, createChatApp);
