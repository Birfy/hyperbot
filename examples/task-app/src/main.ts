import { startLocalApp } from "@hyperbot/local-app";
import { createTaskApp } from "./server.js";

await startLocalApp("Hyperbot Tasks", "HYPERBOT_TASK", 8720, createTaskApp);
