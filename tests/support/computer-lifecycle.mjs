import { createApi } from "../../packages/http/dist/api.js";

export async function createDesktopTestApi(options) {
  const app = createApi(options);
  app.addHook("preClose", () => options.computers.close());
  await options.computers.start();
  return app;
}
