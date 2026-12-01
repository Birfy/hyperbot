import { nativeFinalizationPlugin } from "../packages/agent-core/dist/index.js";
import research from "./web-research-plugin.mjs";

export default {
  ...research,
  id: "web-research-finalization-example",
  plugins: [...research.plugins, nativeFinalizationPlugin],
};
