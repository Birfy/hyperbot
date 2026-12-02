import { computerShellPlugin } from "../packages/computer-shell/dist/index.js";

export default { apiVersion: 1, id: "computer-shell-extension", version: "1", plugins: [computerShellPlugin()] };
