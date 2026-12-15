// Prints the HTML guides in this folder to PDF with a headless Chrome or Edge:
//   npm run docs:pdf                 every guide
//   npm run docs:pdf -- vscode-claude one guide
// The browser is found in the usual places; CHROME=<path> picks another.
// The PDFs are committed, so building the viewer does not need a browser.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));

const CANDIDATES = {
  win32: [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"],
};

const browser = process.env.CHROME || (CANDIDATES[process.platform] || []).find(existsSync);
if (!browser) {
  console.error("No Chrome or Edge found: set CHROME to the browser's program.");
  process.exit(1);
}

const want = process.argv.slice(2);
const guides = readdirSync(HERE)
  .filter((f) => f.endsWith(".html"))
  .map((f) => f.slice(0, -5))
  .filter((name) => !want.length || want.includes(name));
if (!guides.length) {
  console.error(`No guide${want.length ? ` named ${want.join(", ")}` : ""} in ${HERE}`);
  process.exit(1);
}

for (const name of guides) {
  const pdf = join(HERE, `${name}.pdf`);
  execFileSync(
    browser,
    ["--headless", "--disable-gpu", "--no-pdf-header-footer", "--run-all-compositor-stages-before-draw", `--print-to-pdf=${pdf}`, pathToFileURL(join(HERE, `${name}.html`)).href],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  if (!existsSync(pdf)) throw new Error(`${browser} made no PDF for ${name}`);
  console.log(`${name}.pdf  ${(statSync(pdf).size / 1024).toFixed(0)} KB`);
}
