import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "../packages/web-search/dist/index.js";
import { pptxPlugin } from "../packages/pptx/dist/index.js";
import { computerShellPlugin } from "../packages/computer-shell/dist/index.js";

/** Bundled local plugins: web research, PowerPoint, and Computer Shell.
 *  The platform also enables sandbox_python / sandbox_bash when the
 *  hyperbot-sandbox:python3.12 Docker image is present. */
export default {
  apiVersion: 1,
  id: "full-local",
  version: "1",
  plugins: [
    dshDeepSeekSearchPlugin({ apiKey: () => process.env.DEEPSEEK_API_KEY }),
    webSearchToolPlugin({ nativeReader: true, dshOutput: true }),
    pptxPlugin(),
    computerShellPlugin(),
  ],
};
