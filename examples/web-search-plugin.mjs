import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "../packages/web-search/dist/index.js";

export default {
  apiVersion: 1,
  id: "web-search-example",
  version: "1",
  plugins: [dshDeepSeekSearchPlugin({ apiKey: () => process.env.DEEPSEEK_API_KEY }), webSearchToolPlugin({ dshOutput: true })],
};
