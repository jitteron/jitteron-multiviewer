// Where the viewer runs: in a browser behind the relay server, or as the Tauri
// desktop/mobile app, which talks to Second Life directly (native HTTP for
// login, capabilities and assets; a native UDP socket for the circuit).
import { GRIDS, loginToSimulator } from "./login-core.js";
import { md5 } from "./md5.js";

export const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const VIEWER_CHANNEL = "Jitteron Multiviewer";
export const VIEWER_VERSION = "0.2.2.1";

let httpPlugin = null;
/** fetch() without browser CORS / mixed-content limits (Tauri HTTP plugin). */
export async function nativeFetch(url, init) {
  httpPlugin ??= await import("@tauri-apps/plugin-http");
  return httpPlugin.fetch(url, init);
}

export async function invoke(cmd, args, options) {
  const core = await import("@tauri-apps/api/core");
  return core.invoke(cmd, args, options);
}

/**
 * Save bytes as a file the user keeps. The browser downloads a Blob through
 * <a download>; the desktop app writes it to the Downloads folder natively
 * (WebViews don't all handle download links) and falls back to the link.
 * Resolves to a description of where it went.
 */
export async function saveFile(name, bytes, mime = "application/octet-stream") {
  if (IS_TAURI) {
    try {
      const core = await import("@tauri-apps/api/core");
      const path = await core.invoke("save_download", bytes, { headers: { "x-file-name": encodeURIComponent(name) } });
      return `Saved to ${path}`;
    } catch (e) {
      console.warn("[save] native save failed, trying a download link", e);
    }
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name, rel: "noopener" });
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return `Downloaded as ${name}`;
}

/** Log in straight to the grid's login server (desktop app). */
export function nativeLogin(opts) {
  return loginToSimulator(opts, {
    fetch: nativeFetch,
    md5,
    randomId: () => crypto.randomUUID(),
    channel: VIEWER_CHANNEL,
    version: VIEWER_VERSION,
    platformCode: navigator.userAgent.includes("Windows") ? "win" : navigator.userAgent.includes("Mac") ? "mac" : "lnx",
  });
}

export { GRIDS };
