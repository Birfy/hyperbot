import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { Queue } from "./run-queue.js";

export type QueueFactory = (...args: ConstructorParameters<typeof Queue>) => Pick<Queue, keyof Queue>;
export const createQueue: QueueFactory = (...args) => new Queue(...args);

export const executionServices = Object.freeze({ queue: pluginService<QueueFactory>("execution-queue") });

export const executionPlugin: HyperbotPlugin = {
  id: "execution-queue",
  version: "1",
  provides: [executionServices.queue],
  activate(host) { host.provide(executionServices.queue, createQueue); },
};

export { builtinToolPlugins, createRunTools, executionToolServices, toolsFromPlugins, type DesktopToolFactory, type RunToolOptions } from "./tool-plugins.js";

export { runHooksFromPlugins } from "./run-hooks.js";
