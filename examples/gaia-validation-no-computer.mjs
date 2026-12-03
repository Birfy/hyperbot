import research from "./web-research-extended-plugin.mjs";
import sandbox from "./python-sandbox-plugin.mjs";

export default {
  ...research,
  id: "gaia-validation-no-computer",
  plugins: [...research.plugins, ...sandbox.plugins],
};
