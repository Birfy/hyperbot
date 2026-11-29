import type { HyperbotPlugin } from "@hyperbot/runtime";
import { platformServices, type ServerExtensionV1 } from "@hyperbot/core";
import type { FeatureSwitches } from "@hyperbot/persistence/features";

export function computerBackendPlugin(env: NodeJS.ProcessEnv, extension: Pick<ServerExtensionV1, "computerBackend">,
                                      revision?: string, apiCredentials?: readonly string[]): HyperbotPlugin {
  const service = platformServices.computerBackend;
  return { id: "bot-computer", version: "1", provides: [service], async activate(host) {
    const socket = apiCredentials && env.HYPERBOT_DESKTOP_SOCKET;
    if (socket) {
      const { desktopToken } = await import("@hyperbot/computer");
      const token = desktopToken(env.HYPERBOT_DESKTOP_TOKEN);
      if (apiCredentials.includes(token)) throw new Error("Desktop host credentials must differ from public API and worker credentials");
      const { RemoteComputerBackend } = await import("@hyperbot/computer/remote");
      host.provide(service, { backend: new RemoteComputerBackend(socket, token) });
    } else if (extension.computerBackend) {
      host.provide(service, { backend: extension.computerBackend, revision });
    } else if (env.HYPERBOT_DESKTOP_IMAGE) {
      const { DockerComputerBackend } = await import("@hyperbot/computer/docker");
      host.provide(service, { backend: new DockerComputerBackend(env.HYPERBOT_DESKTOP_IMAGE, env.HYPERBOT_DOCKER_COMMAND || "docker") });
    } else host.provide(service, null);
  } };
}

export function platformPlugins(env: NodeJS.ProcessEnv, features: FeatureSwitches,
                                extension: Pick<ServerExtensionV1, "computerBackend" | "connectorTransport">,
                                revision: string | undefined, apiCredentials: readonly string[]): HyperbotPlugin[] {
  const plugins: HyperbotPlugin[] = [];
  if (features.enabled("desktop-cua")) plugins.push(computerBackendPlugin(env, extension, revision, apiCredentials));
  if (features.enabled("app-connections")) {
    const service = platformServices.connectorTransport;
    plugins.push({ id: "connector-composio", version: "1", provides: [service], async activate(host) {
      if (extension.connectorTransport) host.provide(service, extension.connectorTransport);
      else if (env.HYPERBOT_COMPOSIO_API_KEY) {
        const { ComposioSdkTransport } = await import("@hyperbot/composio");
        host.provide(service, new ComposioSdkTransport(env.HYPERBOT_COMPOSIO_API_KEY));
      } else host.provide(service, null);
    } });
  }
  return plugins;
}
