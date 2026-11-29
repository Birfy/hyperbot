import type { activatePlugins, HyperbotPlugin } from "@hyperbot/runtime";
import { platformServices } from "@hyperbot/core";
import { ComputerManager } from "@hyperbot/execution/computers";
import type { Store } from "@hyperbot/persistence/store";

export function desktopProviderRevision(host: Awaited<ReturnType<typeof activatePlugins>>,
                                        external: ReadonlyMap<string, HyperbotPlugin>): string | undefined {
  const binding = host.get(platformServices.computerBackend);
  const owner = host.provider(platformServices.computerBackend);
  return owner && external.has(owner.id) ? JSON.stringify([owner.id, owner.version, binding?.revision ?? null]) : binding?.revision;
}

export async function openIntegrations(store: Store, host: Awaited<ReturnType<typeof activatePlugins>>,
                                       external: ReadonlyMap<string, HyperbotPlugin>, env: NodeJS.ProcessEnv) {
  const binding = store.features.enabled("desktop-cua") && host.get(platformServices.computerBackend);
  const computers = binding ? new ComputerManager(store, binding.backend,
    Number(env.HYPERBOT_DESKTOP_LIMIT || 2), Number(env.HYPERBOT_DESKTOP_IDLE_MS || 600_000), Date.now,
    desktopProviderRevision(host, external)) : undefined;

  if (!store.features.enabled("app-connections")) return { computers };
  const transport = host.get(platformServices.connectorTransport);
  const policy = env.HYPERBOT_COMPOSIO_TOOLKITS;
  if (!transport && !policy && !env.HYPERBOT_COMPOSIO_API_KEY) return { computers };
  const address = env.HYPERBOT_PUBLIC_URL;
  if (!policy || !address || !transport) {
    throw new Error("Configure the toolkit policy, Hyperbot public URL and either a connector transport or the Composio API key");
  }
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password) {
    throw new Error("Hyperbot public URL for Composio must use HTTPS outside loopback");
  }
  const { ComposioProvider, readConnectorPolicy } = await import("@hyperbot/composio/gateway");
  const owner = host.provider(platformServices.connectorTransport);
  const revision = owner && external.has(owner.id) ? [owner.id, owner.version] : undefined;
  const connector = new ComposioProvider(store, transport, readConnectorPolicy(policy), url, env.HYPERBOT_COMPOSIO_WEBHOOK_SECRET, revision);
  return { computers, connector };
}
