import { dockerPythonSandboxPlugin, sandboxToolsPlugin } from "../packages/sandbox/dist/index.js";

export default {
  apiVersion: 1,
  id: "python-sandbox-example",
  version: "1",
  plugins: [
    dockerPythonSandboxPlugin({ image: "python:3.12-slim-bookworm", cli: process.env.HYPERBOT_DOCKER_COMMAND }),
    sandboxToolsPlugin(),
  ],
};
