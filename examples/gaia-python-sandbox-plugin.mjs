import search from "./web-search-plugin.mjs";
import sandbox from "./python-sandbox-plugin.mjs";

export default {
  apiVersion: 1,
  id: "gaia-python-sandbox-example",
  version: "1",
  plugins: [...search.plugins, ...sandbox.plugins],
};
