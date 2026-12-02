import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "../packages/web-search/dist/index.js";

export default {
  apiVersion: 1,
  id: "web-research-example",
  version: "1",
  plugins: [
    dshDeepSeekSearchPlugin({ apiKey: () => process.env.DEEPSEEK_API_KEY }),
    webSearchToolPlugin({ nativeReader: true, dshOutput: true, fetchedPages: 96 }),
  ],
};
