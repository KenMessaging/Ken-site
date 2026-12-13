import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const read = file => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const home = await read("index.html");
for (const page of ["index", "features", "functions", "news", "register", "ken-plus", "donate", "legal"]) {
  const html = await read(`${page}.html`);
  assert.equal(html.match(/<header\b[\s\S]*?<\/header>/)[0], home.match(/<header\b[\s\S]*?<\/header>/)[0]);
  assert.equal((html.match(/class="announcement"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /class="eyebrow"|class="plus-badge"/);
}
for (const [, location] of (await read("sitemap.xml")).matchAll(/<loc>(.*?)<\/loc>/g)) {
  const url = new URL(location);
  const html = await read(url.pathname === "/" ? "index.html" : url.pathname.slice(1));
  assert.ok(html.includes(`<link rel="canonical" href="${url.href}">`));
  assert.doesNotMatch(html, /name="robots" content="noindex"/);
}
const functions = await read("functions.html");
for (const [, screenshot] of functions.matchAll(/<img src="(screenshots\/[^"]+)"/g)) {
  await read(screenshot.split("?")[0]);
}
const news = await read("news.html");
const iconURL = new URL(news.match(/class="testflight-logo" src="([^"]+)"/)[1]);
assert.equal(iconURL.origin, "https://kenmessaging.app");
const icon = await readFile(new URL(`..${iconURL.pathname}`, import.meta.url));
assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
console.log("Shared layout and indexable canonical pages verified.");
