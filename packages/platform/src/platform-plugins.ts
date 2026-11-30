import type { HyperbotPlugin } from "@hyperbot/runtime";
import { platformServices } from "@hyperbot/core";
import type { FeatureSwitches } from "@hyperbot/persistence/features";

export function computerBackendPlugin(env: NodeJS.ProcessEnv, apiCredentials?: readonly string[]): HyperbotPlugin {
  const service = platformServices.computerBackend;
  return { id: "bot-computer", version: "1", provides: [service], async activate(host) {
    const socket = apiCredentials && env.HYPERBOT_DESKTOP_SOCKET;
    if (socket) {
      const { desktopToken } = await import("@hyperbot/computer-protocol");
      const token = desktopToken(env.HYPERBOT_DESKTOP_TOKEN);
      if (apiCredentials.includes(token)) throw new Error("Desktop host credentials must differ from public API and worker credentials");
      const { RemoteComputerBackend } = await import("@hyperbot/computer/remote");
      host.provide(service, { backend: new RemoteComputerBackend(socket, token) });
    } else if (env.HYPERBOT_DESKTOP_IMAGE) {
      const { DockerComputerBackend } = await import("@hyperbot/computer/docker");
      host.provide(service, { backend: new DockerComputerBackend(env.HYPERBOT_DESKTOP_IMAGE, env.HYPERBOT_DOCKER_COMMAND || "docker") });
    } else host.provide(service, null);
  } };
}

export function platformPlugins(env: NodeJS.ProcessEnv, features: FeatureSwitches,
                                apiCredentials: readonly string[], database: string): HyperbotPlugin[] {
  const plugins: HyperbotPlugin[] = [];
  if (features.enabled("desktop-cua")) plugins.push(computerBackendPlugin(env, apiCredentials));
  if (features.enabled("app-connections")) {
    const service = platformServices.connectorTransport;
    plugins.push({ id: "connector-composio", version: "1", provides: [service], async activate(host) {
      if (env.HYPERBOT_COMPOSIO_API_KEY) {
        const { ComposioSdkTransport } = await import("@hyperbot/composio");
        const catalogPath = database === ":memory:" ? undefined : `${database}.composio-catalog.json`;
        host.provide(service, new ComposioSdkTransport(env.HYPERBOT_COMPOSIO_API_KEY, { catalogPath }));
      } else host.provide(service, null);
    } });
  }
  return plugins;
}
