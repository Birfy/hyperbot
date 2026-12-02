import research from "./web-research-extended-plugin.mjs";
import computerShell from "./computer-shell-plugin.mjs";
import sandbox from "./python-sandbox-plugin.mjs";

export default {
  ...research,
  id: "gaia-validation-tools",
  plugins: [...research.plugins, ...sandbox.plugins, ...computerShell.plugins],
};
