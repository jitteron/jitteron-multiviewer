import { defineConfig } from "vite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));

// Build stamp: a hash of the client sources plus the build time, shown in the UI
// so it is easy to confirm which version a browser is actually running.
function sourceHash(dir) {
  const h = createHash("sha1");
  const walk = (d) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 8);
}
const BUILD = `${sourceHash(join(HERE, "client/src"))} · ${new Date().toISOString().slice(0, 16).replace("T", " ")}Z`;

// Files the relay server normally serves itself: the protocol template and the
// system avatar (from `npm run fetch-template`). The Tauri app has no relay, so
// the dev server serves them and app builds copy them into dist.
const DATA = join(HERE, "server/data");
const DIST = join(HERE, "dist");
function viewerData({ copy }) {
  const resolve = (url) => {
    const p = decodeURIComponent(url.split("?")[0]);
    if (p === "/message_template.msg") return join(DATA, "message_template.msg");
    if (p.startsWith("/character/") && !p.includes("..")) return join(DATA, "character", p.slice("/character/".length));
    return null;
  };
  return {
    name: "jitteron-multiviewer-data",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = resolve(req.url || "");
        if (!file || !existsSync(file)) return next();
        res.setHeader("Content-Type", file.endsWith(".json") ? "application/json" : file.endsWith(".xml") ? "text/xml" : "application/octet-stream");
        res.end(readFileSync(file));
      });
    },
    closeBundle() {
      if (!copy) return;
      const tpl = join(DATA, "message_template.msg");
      if (!existsSync(tpl)) throw new Error("server/data is missing: run `npm run fetch-template` first");
      copyFileSync(tpl, join(DIST, "message_template.msg"));
      mkdirSync(join(DIST, "character"), { recursive: true });
      for (const f of readdirSync(join(DATA, "character"))) copyFileSync(join(DATA, "character", f), join(DIST, "character", f));
    },
  };
}

// Set by the Tauri CLI while it runs the dev server or the build for the app.
const TAURI_PLATFORM = process.env.TAURI_ENV_PLATFORM;

// The client lives in ./client; the relay server serves ./dist in production,
// and the Tauri app bundles it.
export default defineConfig(({ mode }) => ({
  root: "client",
  publicDir: false,
  plugins: [viewerData({ copy: !!TAURI_PLATFORM || mode === "tauri" })],
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    // WebView2 on Windows is Chromium; the other WebViews take modern ES
    target: TAURI_PLATFORM === "windows" ? "chrome105" : "es2022",
    chunkSizeWarningLimit: 2500,
  },
  worker: { format: "es" },
  define: { __BUILD__: JSON.stringify(BUILD) },
  resolve: { dedupe: ["three"] },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:8080",
      "/mcp": "http://localhost:8080",
      "/ws": { target: "ws://localhost:8080", ws: true },
    },
  },
}));
