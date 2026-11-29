import { executionServices } from "@hyperbot/execution";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { createApi } from "./api.js";

export { createApi } from "./api.js";

export const httpServices = Object.freeze({ api: pluginService<typeof createApi>("http-api") });

export const httpPlugin: HyperbotPlugin = {
  id: "http-api",
  version: "1",
  provides: [httpServices.api],
  requires: [executionServices.queue],
  activate(host) {
    const queueFactory = host.require(executionServices.queue);
    host.provide(httpServices.api, (options) => createApi({ ...options, queueFactory }));
  },
};
