import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function recordedContext(browser, id, options = {}) {
  const configured = process.env.HYPERBOT_BROWSER_RECORDINGS;
  const root = configured && resolve(configured);
  const directory = root && join(root, id);
  const { width, height } = options.viewport ?? { width: 1200, height: 820 };
  if (directory) await mkdir(directory, { recursive: true });
  const context = await browser.newContext({
    viewport: { width, height }, ...options,
    ...(directory && { recordVideo: { dir: directory, size: { width, height } } }),
  });
  const videos = [];
  context.on("page", (page) => {
    if (page.video()) videos.push(page.video());
  });
  return {
    context, directory,
    async close() {
      await context.close();
      if (directory) await Promise.all(videos.map(async (video, index) => {
        const file = await video.path();
        await video.saveAs(join(directory, index ? `browser-${index + 1}.webm` : "browser.webm"));
        await rm(file);
      }));
    },
  };
}
