const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<title>ready</title>");
    if (await page.title() !== "ready") throw Error("browser smoke failed");
  } finally { await browser.close(); }
})();
