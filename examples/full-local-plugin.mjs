import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "../packages/web-search/dist/index.js";
import { pptxPlugin } from "../packages/pptx/dist/index.js";
import { computerShellPlugin } from "../packages/computer-shell/dist/index.js";

/** Bundled local plugins: web research, PowerPoint, and Computer Shell.
 *  Platform local-tools also offer local_bash (DSH OS confinement) without Docker,
 *  and sandbox_python / sandbox_bash when hyperbot-sandbox:python3.12 is present. */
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
