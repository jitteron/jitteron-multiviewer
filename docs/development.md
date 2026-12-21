# Development

How to set up, run, test and build Jitteron Multiviewer. For what the app does and how to configure it, see [Technical documentation](technical.md).

<details>
<summary><b>Contents</b></summary>

- [Requirements](#requirements)
- [Set up and run](#set-up-and-run)
- [npm scripts](#npm-scripts)
- [Testing](#testing)
- [Project layout](#project-layout)
- [How it's built](#how-its-built)
- [Desktop app (Tauri 2)](#desktop-app-tauri-2)
- [Docker image](#docker-image)
- [Deploying](#deploying)

</details>

## Requirements

| For | You need |
| --- | --- |
| The browser version and tests | [Node.js](https://nodejs.org) 20 or later (Vite 7 needs 20.19+) |
| Desktop app for Windows or Linux | [Docker](https://docs.docker.com/get-docker/) with BuildKit. No Rust or C++ toolchain on the host. |
| Desktop app for macOS | A Mac with Xcode's command line tools, [Rust](https://rustup.rs) and Node 22 |
| Running the desktop app from source | [Rust](https://rustup.rs) and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS |

## Set up and run

```bash
npm install
npm run fetch-template   # message template and avatar files into server/data/
npm run dev              # relay on :8080 + Vite on :5173 (proxied)
```

Open <http://localhost:5173>.

> [!NOTE]
> `fetch-template` downloads the protocol message template and the system avatar files (skeleton, base meshes, attachment points) from the Firestorm viewer sources. They go in `server/data/`, which git ignores.

To run the desktop app from source instead:

```bash
npm run app:dev
```

## npm scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Relay (with `--watch`) and Vite dev server together |
| `npm run dev:client` | Vite dev server only |
| `npm start` | The relay, serving the built client from `dist/` |
| `npm run build` | Build the client into `dist/` |
| `npm test` | Run the tests (`node --test test/*.test.js`) |
| `npm run fetch-template` | Download the message template and avatar files |
| `npm run app:dev` | Run the desktop app from source |
| `npm run build:app` | Build the client for the desktop app (`vite build --mode tauri`) |
| `npm run app:build` | Build the desktop app for this machine |
| `npm run app:build:windows` | Build the Windows app in Docker, into `release/windows/` |
| `npm run app:build:linux` | Build the Linux app in Docker, into `release/linux/` |
| `npm run app:build:mac` | Build the macOS app for Apple Silicon |
| `npm run app:build:mac:universal` | Build one macOS app for Apple Silicon and Intel |

## Testing

```bash
npm test
```

The tests use Node's built-in test runner and need no Second Life account. They cover the protocol codec, login, the relay's network guard, sessions and reconnecting, MCP, AI chat, RLV, outfits, groups, profiles, assets and more.

### Mock grid

[`test/mock-grid.js`](../test/mock-grid.js) is a small fake grid for end-to-end testing without credentials. It has an XML-RPC login, a seed capability, an event queue, and a UDP "simulator" that completes the handshake and sends terrain, a few objects, an avatar and chat.

1. Start the mock grid:

   ```bash
   node test/mock-grid.js
   ```

2. Start the relay so it may reach it:

   ```bash
   ALLOW_PRIVATE_NETWORKS=true LOGIN_URIS=http://127.0.0.1:9100/ npm run dev
   ```

3. Add an account with grid **Other grid (login URI)**, login URI `http://127.0.0.1:9100/` and any username and password. Several accounts can log in at once.

> [!TIP]
> On Windows PowerShell, set the variables first: `$env:ALLOW_PRIVATE_NETWORKS='true'; $env:LOGIN_URIS='http://127.0.0.1:9100/'; npm run dev`

## Project layout

```text
client/
  index.html            the page
  icons/                logo and favicons
  src/
    main.js             the interface: sidebar, panels, dialogs, keys and mouse
    multi/              multi-account parts (sessions, the 3D view, tool windows, accounts, music)
    mcp/                the MCP interface for AI agents
    ai/                 AI chat (Grok)
    chatlog/            saving chats to files
    gallery/            pictures and videos of the 3D view
    net/ session/ world/ render/ avatar/ audio/ ui/
                        the viewer: protocol, world state, renderer, avatars, sound, windows
server/                 the relay (Node), for the browser version
src-tauri/              the desktop app (Tauri 2, Rust)
docker/                 Dockerfile for building the desktop app
test/                   tests and the mock grid
docs/                   documentation and screenshots
```

## How it's built

```mermaid
flowchart TB
  main["main.js<br/>interface"] --> accounts["multi/accounts.js<br/>saved accounts"]
  main --> session["multi/session.js<br/>one account (no DOM)"]
  main --> graphics["multi/graphics.js<br/>the single 3D view"]
  main --> tools["multi/tools.js<br/>tool windows per account"]
  session --> agent["session/ Agent<br/>protocol and world state"]
  graphics --> renderer["render/ WorldRenderer"]
  tools --> headless["multi/headless.js<br/>stand-ins without a renderer"]
  main --> mcp["mcp/<br/>MCP tools and bridge"]
  main --> ai["ai/<br/>AI chat engine"]
```

### The account session

[`client/src/multi/session.js`](../client/src/multi/session.js) is one account. It touches no DOM, and owns:

- its `Agent`, chat and IM history, and notices
- auto-accept rules, with RLV's teleport rules first
- reconnecting
- the headless camera: without a renderer, the agent's camera is kept just behind the avatar, so the simulator's interest list stays around it

### The 3D view

[`client/src/multi/graphics.js`](../client/src/multi/graphics.js) is the single 3D view.

- It attaches a `WorldRenderer` to one session and builds the scene from what that session's agent already knows (`WorldRenderer.hydrate()`).
- It disposes of the renderer again with `WorldRenderer.dispose()` (GPU device, decoder workers, scene).
- Sound and media ([`ui/media-ui.js`](../client/src/ui/media-ui.js)) and RLV's camera and vision rules ([`ui/rlv-ui.js`](../client/src/ui/rlv-ui.js)) come and go with it.
- It pauses while another account is on screen.
- The renderer's code (three.js, sound, RLV's camera rules, the build window) is loaded the first time 3D is turned on. Until then the page holds none of it.

### Tool windows

- [`client/src/multi/tools.js`](../client/src/multi/tools.js): one account's tool windows: the viewer's inventory, outfits, search and build windows (`ui/`). Each window sees the agent through a wrapper that records the window's event listeners, so it can be thrown away cleanly.
- [`client/src/multi/headless.js`](../client/src/multi/headless.js): what the tool windows need without a renderer, kept small. **Attach to…** loads only `attachment_points.json`, not the system avatar. A texture preview uses one decoder worker, which stops 30 s after the last preview.

### AI

- [`client/src/mcp/`](../client/src/mcp/): the MCP interface: protocol, tools, texture uploads (JPEG 2000 encoding), and the page's side of the bridge. [`server/mcp.js`](../server/mcp.js) and [`src-tauri/src/mcp.rs`](../src-tauri/src/mcp.rs) carry requests to the page. What an agent reads about the tools is in [`client/src/mcp/guide.js`](../client/src/mcp/guide.js). See [mcp.md](mcp.md).
- [`client/src/ai/`](../client/src/ai/): AI chat: engine, prompts, Grok calls, usage, storage and its window. [`server/ai-proxy.js`](../server/ai-proxy.js) forwards a browser's calls to xAI. See [ai-chat.md](ai-chat.md).

### Additions to the viewer code

The rest (`net/`, `session/`, `world/`, `render/`, `avatar/`, `audio/`, `ui/`) is the viewer's, with a few additions:

- `Agent.setLowBandwidth()`, `answerFriendship()` and `requestBalance()`
- the renderer's `hydrate()` / `dispose()`, and a `ResizeObserver` so it follows its pane
- the per-session native UDP transport

## Desktop app (Tauri 2)

### Windows and Linux

Both build entirely in Docker ([`docker/app.Dockerfile`](../docker/app.Dockerfile)):

```bash
npm run app:build:windows   # release/windows/: jitteron-multiviewer.exe and "Jitteron Multiviewer_<version>_x64-setup.exe"
npm run app:build:linux     # release/linux/: jitteron-multiviewer and a .deb
```

Windows is cross-compiled with `cargo-xwin`, which downloads Microsoft's C runtime and Windows SDK files (Microsoft's license applies).

### macOS

macOS builds need a Mac:

```bash
rustup target add aarch64-apple-darwin   # once
npm ci
npm run app:build:mac                    # Apple Silicon: src-tauri/target/aarch64-apple-darwin/release/bundle/ (.app and .dmg)
```

`npm run app:build:mac:universal` makes one app for Apple Silicon and Intel Macs. Run `rustup target add x86_64-apple-darwin` first.

> [!WARNING]
> The app is ad-hoc signed (Apple Silicon runs no unsigned code) but not notarized, so macOS refuses to open it the first time. Click **Done**, then **System Settings → Privacy & Security → Open Anyway** (macOS 15 and later). On older macOS, right-click the app and choose **Open**. You can also run `xattr -dr com.apple.quarantine "/Applications/Jitteron Multiviewer.app"`. Signing with an Apple Developer ID and notarizing would remove the warning.

The version comes from [`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json).

## Docker image

The [`Dockerfile`](../Dockerfile) builds the browser version and the relay into one image:

```bash
docker build -t jitteron-multiviewer .
docker run -p 8081:8080 -v jitteron-multiviewer-cache:/data jitteron-multiviewer
```

Or use Compose, which reads `.env` (see [`.env.example`](../.env.example)):

```bash
docker compose up --build
```

| Build argument | Meaning |
| --- | --- |
| `FIRESTORM_REF` | The Firestorm sources ref to fetch the template and avatar files from (default `master`) |
| `BUILD_CA_PEM` | A CA certificate (PEM text), when building behind a TLS-intercepting proxy |

The image runs as the `node` user, keeps its asset cache in `/data/cache`, and has a health check on `/health`. The relay's environment variables are listed in [Technical documentation → Environment variables](technical.md#environment-variables).

## Deploying

[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) builds every deployable on GitHub's runners:

| Deployable | Built on | Output |
| --- | --- | --- |
| Windows app | `windows-latest` | NSIS installer and a portable `.exe` |
| macOS app | `macos-latest` | Universal `.dmg` (Apple Silicon and Intel), ad-hoc signed |
| Linux app | `ubuntu-22.04` | `.deb`, `.rpm` and `.AppImage` |
| Docker image | `ubuntu-latest` | `ghcr.io/<owner>/jitteron-multiviewer` for `linux/amd64` and `linux/arm64` |

The tests run first; nothing is built if they fail.

- **Release:** bump the version in `package.json` and `src-tauri/tauri.conf.json`, then push a matching tag (`git tag v0.2.0 && git push origin v0.2.0`). The workflow checks the tag against both versions, pushes the image as `0.2.0`, `0.2` and `latest`, and publishes a GitHub release with the installers attached.
- **Build without releasing:** **Actions → Deploy → Run workflow**. The installers are kept as workflow artifacts and the image is pushed tagged with the branch name and commit.
