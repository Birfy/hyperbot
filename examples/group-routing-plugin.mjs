import { groupRoutingPlugin } from "../packages/group-routing/dist/index.js";

export default {
  apiVersion: 1,
  id: "group-routing-example",
  version: "1",
  plugins: [groupRoutingPlugin({ fallback: "first" })],
};
