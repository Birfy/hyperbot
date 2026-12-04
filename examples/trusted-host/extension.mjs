import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { toolSchemaDigest, toolServices } from "@hyperbot/core";
import { trustedHostExecutionPlugin } from "@hyperbot/execution";

const state = process.env.EXAMPLE_HOST_STATE ?? "host-state";
const binding = JSON.parse(await readFile(join(state, "binding.json"), "utf8"));
const reference = { id: "project-data", version: "1" };
const parameters = { type: "object", properties: {}, additionalProperties: false };
const description = {
  name: "read_project_status", version: "1",
  description: "Read the current status of the Atlas research project.",
  effect: "read",
};
const entry = { ...description, schemaDigest: toolSchemaDigest(parameters) };
const allowed = (scope, catalog) => scope.appId === binding.appId && scope.userId === binding.userId
  && catalog.id === reference.id && catalog.version === reference.version;

export default {
  apiVersion: 1, id: "research-host-example", version: "1",
  plugins: [
    trustedHostExecutionPlugin([{
      ...binding, id: "research-example", version: "1",
      toolCatalogs: [reference],
      modelRoutes: [{
        id: "research-gateway", version: "1",
        model: { id: process.env.EXAMPLE_MODEL, acceptsImages: false },
        baseUrl: process.env.EXAMPLE_MODEL_URL, apiKey: process.env.EXAMPLE_MODEL_KEY,
      }],
    }]),
    {
      id: "research-example-tools", version: "1", contributes: [toolServices.scoped],
      activate(host) {
        host.contribute(toolServices.scoped, {
          definitions: () => [],
          catalog: {
            list: (scope, catalog) => allowed(scope, catalog) ? [{ entry, binding: "atlas-status-v1" }] : [],
            resolve: (scope, catalog, name) => allowed(scope, catalog) && name === entry.name
              ? { definition: { ...description, parameters }, binding: "atlas-status-v1" } : undefined,
          },
          async execute() {
            return { content: await readFile(join(state, "status.txt"), "utf8") };
          },
        });
      },
    },
  ],
};
