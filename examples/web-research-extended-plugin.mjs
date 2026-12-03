import { webResearchPlugin } from "./web-research-plugin.mjs";

export default {
  ...webResearchPlugin({ searchQueries: Infinity, fetchedPages: Infinity }),
  id: "web-research-extended-example",
};
