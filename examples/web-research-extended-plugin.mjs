import { nativeToolIterationsPlugin } from "../packages/agent-core/dist/index.js";
import research from "./web-research-plugin.mjs";

export default {
  ...research,
  id: "web-research-extended-example",
  plugins: [...research.plugins, nativeToolIterationsPlugin(64)],
};
