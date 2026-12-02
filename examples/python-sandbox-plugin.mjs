import { dockerPythonSandboxPlugin, sandboxToolsPlugin } from "../packages/sandbox/dist/index.js";

export default {
  apiVersion: 1,
  id: "python-sandbox-example",
  version: "1",
  plugins: [
    dockerPythonSandboxPlugin({ cli: process.env.HYPERBOT_DOCKER_COMMAND }),
    sandboxToolsPlugin(),
  ],
};
