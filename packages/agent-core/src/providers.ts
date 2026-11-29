import { RollingSummary, type ModelCatalog, type ServerExtensionV1, type SummarizeContext } from "@hyperbot/core";

const identityPart = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function configureModelCatalog(extension: Pick<ServerExtensionV1, "modelCatalog">, native: ModelCatalog): ModelCatalog {
  if (!extension.modelCatalog) return native;
  const catalog = extension.modelCatalog(native);
  if (!catalog || typeof catalog.list !== "function") throw new Error("Server extension modelCatalog must return a model catalog");
  return catalog;
}

export function configureContextCompressor(extension: Pick<ServerExtensionV1, "contextCompressor">, summarize: SummarizeContext) {
  const defaultCompressor = new RollingSummary(summarize, "agent-core-full-compact", "1");
  const custom = extension.contextCompressor;
  if (typeof custom !== "function") return custom ?? defaultCompressor;
  const policy = custom({ defaultCompressor, summarize });
  if (!policy || typeof policy.compact !== "function" || !identityPart.test(policy.id) || !identityPart.test(policy.version)) {
    throw new Error("Server extension contextCompressor must return a versioned context policy");
  }
  return policy;
}
