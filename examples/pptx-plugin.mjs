import { pptxPlugin } from "../packages/pptx/dist/index.js";

export default {
  apiVersion: 1,
  id: "pptx-example",
  version: "1",
  plugins: [pptxPlugin()],
};
