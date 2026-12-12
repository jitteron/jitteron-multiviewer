# Jitteron Multiviewer

A Second Life viewer for running **several accounts at once** (bots and alts). Every logged-in account runs **without graphics**: no renderer, no texture or mesh downloads, and a lower bandwidth throttle. Turn **3D graphics** on for **one account at a time** when you need to look around. Turning it on for another account moves the 3D view there, and the first account goes back to running headless.


## Using it

- **Accounts** (left): add accounts with **+ Add account**. Each account has a grid (Second Life, Aditi or any login URI; through the relay server, only the grids it allows, see below), a start location and bot options. A remembered password is stored in the browser as the hash the login protocol sends (`$1$` + MD5), as desktop viewers store it. Without one, the viewer asks for the password at login.
- **The logo** shows a blank page where an account's page would be; click it again, or click an account, to bring the account's page back. **«** folds the sidebar down to a slim rail with the accounts' initials, and **»** opens it again.
- **Log in all / Log out all**: logs in every account with a remembered password, three seconds apart.
- **3D off / 3D on** (top bar): graphics for the selected account. While another account has them, a banner offers **Show it** or **Move here**. The 3D view stops drawing while you look at a different account.
- **Without graphics**: a mini-map (double-click to teleport within the region), position, parcel, balance and a move pad. The movement keys (WASD, arrows, E/C, F to fly) work for the selected account either way.
- **People / Friends / Notices / Info** (right):
  - **Notices** collects the account's script dialogs (`llDialog`, `llTextBox`), teleport offers and requests, friendship and inventory offers, URL offers and alerts, so each can be answered later. A new notice for an account you aren't looking at shows a toast with **Show**.
  - **Info** shows network and object counts.
- **Chat**: nearby chat and IM tabs, kept per account. `/channel text` chats on a channel. **All accounts** sends the nearby chat from every online account.
- **Bring others here**: teleports every other online account to where the selected one stands.
- **Teleport…**: a region, coordinates or SLURL, or Home, for the selected account or for all online accounts.
- **The viewer's tools** (second toolbar row), for the selected account. Each account has its own windows, titled with its name. They hide while you look at another account and come back as you left them. A window opened from the toolbar fills the area below the toolbars and right of the sidebar, and replaces the one open before. **Home** closes it and shows the 3D view, or the view without graphics.

  | Tool | Without 3D graphics | With 3D graphics |
  | --- | --- | --- |
  | **Inventory** (Ctrl+I): folders, wear / attach / detach, rez, give, landmarks, notecard and script editor, texture preview, trash | ✓ | ✓, and items dragged onto the 3D view rez, wear, texture a face, teleport or play |
  | **Outfits**: saved outfits and what is worn | ✓ | ✓ |
  | **Search** (Ctrl+F): people, groups, places, land, events, classifieds | ✓ | ✓ |
  | **World map**: tiles, teleport by double-click | ✓ | ✓ |
  | **AO**: Firestorm AO sets from `#Firestorm/#AO` | ✓ | ✓ |
  | **Shape**: hide the system avatar | ✓ | ✓, plus the shape sliders (local preview) |
  | **Build** (Ctrl+B): create, select, move / rotate / scale, link, edit prims and faces | — | ✓ (the window comes and goes with the 3D view) |
  | **♫ Music**: the parcel's music stream (start / stop, volume, copy or open the URL) | ✓ | ✓ |
  | **Sound & media**: in-world sounds and parcel media | — | ✓ (they play for the account with 3D) |

  With 3D graphics there is also everything the viewer's 3D view has: HUD attachments (touch, drag), mouselook (M), scripts that take the mouse button, the object / avatar / land menu on right-click (touch, sit, inspect, detach, debug info), and Firestorm's keys and menu shortcuts (see **Settings → Controls**).
- **Parcel music**: one account streams at a time, with or without 3D graphics. **Start** in another account's ♫ Music window switches the stream to that account. The account streaming has a ♫ mark in the sidebar. Its stream follows it from parcel to parcel.
- **RLV**: per account (**Account… → Enable RLV**, from its next login). The RestrainedLove engine runs in every account, with or without graphics. Chat, IM, teleport, sit, outfit and inventory restrictions, `@accepttp` / `@tplure`, the `#RLV` shared folder and the replies on channels all work for headless accounts too. Camera, vision and `@setenv` restrictions apply to the 3D view. The **RLV** tab lists the account's active restrictions.

Bot options per account (**Account…**):

| Option | Default | Meaning |
| --- | --- | --- |
| Log in when the viewer starts | off | Needs a remembered password |
| Reconnect after a dropped connection | on | Retries after 15 s, 30 s, 1 min, 2 min, then every 5 min. Not after a logout or a wrong password. |
| Accept teleport offers from my other accounts here | on | So **Offer TP** between your own accounts just works |
| Also accept teleport offers from | — | Names or UUIDs, comma-separated; `*` for anyone |
| Accept inventory offers automatically | off | |
| Enable RLV | off | From the account's next login |

**AI agents (MCP)**: an AI agent such as Claude can drive the accounts you allow, one by one (**Account… → Let AI agents use this account**, off by default). It sees round them, takes pictures with the 3D view, chats, sends IMs, teleports, answers dialogs and offers, and uploads textures and puts them on prims. **Settings → AI agents** has the address, the token and a ready-made Claude Code command. See [docs/mcp.md](docs/mcp.md).

**AI chat (Grok)**: AIChat's AI in the viewer. Switched on for an account (**AI chat**, off by default), Grok takes part in nearby chat as that avatar: it decides when to speak or waits to be named, has trigger and stop words, a follow-up window, cooldown and listen distance, keeps the newest lines word for word and folds older ones into a memory, and counts every call's tokens and cost. It can also answer IMs, like Bots: one conversation and one memory per person, with typing, hand-over when you write yourself, a per-hour limit, and a bar on each IM to stop or start the AI for that person (remembered). Each account has its own character, settings, memory and optionally its own xAI key; a default key, model and global context are shared. See [docs/ai-chat.md](docs/ai-chat.md).

**Settings** has the draw distance for accounts without graphics (32 m by default; shorter uses less bandwidth and memory) and the 3D options: renderer, draw distance, texture size, detail, shadows, point lights, particles, water, ambient occlusion, reflections, mirrors and environment.

## Run it with Docker

```bash
cd multiviewer
docker compose up --build
```

Open <http://localhost:8081> (`MULTIVIEWER_PORT`, so it can run next to the viewer on 8080). The relay takes the same variables as the [viewer's](../viewer/README.md#run-it-with-docker) (`ALLOW_PRIVATE_NETWORKS`, `LOOPBACK_ALIAS`, `VIEWER_LOGIN_URI`, asset cache, …). The login channel defaults to `Jitteron Multiviewer` (`VIEWER_CHANNEL`). The relay logs in only to Second Life, Aditi and the login URIs in `LOGIN_URIS` (comma-separated), because a successful login gives the browser a relay token for UDP and capability traffic; `ALLOW_ANY_GRID=true` lets any login URI through, for a relay only you can reach. AI agents connect to the relay's address + `/mcp` ([docs/mcp.md](docs/mcp.md)); `MCP_ENABLED=false` switches that off. The AI chat reaches xAI through the relay's `/api/ai` (only for logged-in viewers, only to `AI_PROXY_HOSTS`, default `api.x.ai`).

Without Compose:

```bash
docker build -t jitteron-multiviewer .
docker run -p 8081:8080 -v jitteron-multiviewer-cache:/data jitteron-multiviewer
```

## Desktop app (Tauri 2)

```bash
cd multiviewer
npm run app:build:windows   # release/windows/: jitteron-multiviewer.exe and the "Jitteron Multiviewer_<version>_x64-setup.exe" installer
npm run app:build:linux     # release/linux/: jitteron-multiviewer and a .deb
```

**macOS (Apple Silicon or Intel)** builds on a Mac with Xcode's command line tools (`xcode-select --install`), [Rust](https://rustup.rs) and Node 22:

```bash
cd multiviewer
rustup target add aarch64-apple-darwin                 # once
npm ci
npm run app:build:mac             # Apple Silicon (M1 and later): src-tauri/target/aarch64-apple-darwin/release/bundle/ (.app and .dmg)
npm run app:dev                   # or run it straight from the source, for the Mac you are on
```

`npm run app:build:mac:universal` makes one app for Apple Silicon and Intel Macs (`rustup target add x86_64-apple-darwin` first). The app is ad-hoc signed (Apple Silicon runs no unsigned code) but not notarized, so the first time macOS says it "could not verify" the app and will not open it. Click **Done**, then **System Settings → Privacy & Security → Open Anyway** (macOS 15 and later; on older macOS, right-click the app → **Open** also works). Or run `xattr -dr com.apple.quarantine "/Applications/Jitteron Multiviewer.app"` after copying it there. Signing with an Apple Developer ID and notarizing would remove the warning. It needs macOS 11 or later, and asks once for the local network when it connects to a grid on your LAN.

Windows and Linux build entirely in Docker ([`docker/app.Dockerfile`](docker/app.Dockerfile)). GitHub can build the Windows, macOS (Apple Silicon, and universal) and Linux installers too: the **Jitteron Multiviewer app** workflow ([`.github/workflows/jitteron-multiviewer-app.yml`](../.github/workflows/jitteron-multiviewer-app.yml)) runs from the Actions tab or when a `jitteron-multiviewer-v*` tag is pushed, and puts the installers on a draft GitHub release named after the version in [`src-tauri/tauri.conf.json`](src-tauri/tauri.conf.json) (publish it to share them; a rerun adds to the same draft, and a published version must be raised before the next build). See the [viewer README](../viewer/README.md#desktop-app-tauri-2) for the details (cross-compiling, native builds, signing). The Rust side ([`src-tauri/src/lib.rs`](src-tauri/src/lib.rs)) keeps one UDP socket per session: `udp_open` returns an id, `udp_send` takes it in an `x-udp-id` header and `udp_close` takes it as an argument. [`src-tauri/src/mcp.rs`](src-tauri/src/mcp.rs) is the MCP endpoint on `127.0.0.1` (port 8082 by default, in Settings).

## Develop

```bash
cd multiviewer
npm install
npm run fetch-template   # message template and avatar files into server/data/
npm run dev              # relay on :8080 + Vite on :5173 (proxied)
npm test
```

`node test/mock-grid.js` starts a fake grid (see the viewer's README). Start the relay with `ALLOW_PRIVATE_NETWORKS=true ALLOW_ANY_GRID=true` (or `LOGIN_URIS=http://127.0.0.1:9100/`) and add accounts with grid **Other grid**, login URI `http://127.0.0.1:9100/` and any username and password. Several accounts can log in to it at once.

## How it's built

- [`client/src/multi/session.js`](client/src/multi/session.js): one account. It owns:
  - its `Agent`, chat and IM history, and notices
  - auto-accept rules, with RLV's teleport rules first
  - reconnecting
  - the headless camera: without a renderer, the agent's camera is kept just behind the avatar, so the simulator's interest list stays around it

  It touches no DOM.
- [`client/src/multi/graphics.js`](client/src/multi/graphics.js): the single 3D view.
  - It attaches a `WorldRenderer` to one session and builds the scene from what that session's agent already knows (`WorldRenderer.hydrate()`).
  - It disposes the renderer again with `WorldRenderer.dispose()` (GPU device, decoder workers, scene).
  - Sound and media ([`ui/media-ui.js`](client/src/ui/media-ui.js)) and RLV's camera and vision rules ([`ui/rlv-ui.js`](client/src/ui/rlv-ui.js)) come and go with it.
  - It pauses while another account is on screen.
  - The renderer's code (three.js, sound, RLV's camera rules, the build window) is loaded the first time 3D is turned on. Until then the page holds none of it.
- [`client/src/multi/headless.js`](client/src/multi/headless.js): what the tool windows need without a renderer, kept small. **Attach to…** loads only `attachment_points.json`, not the system avatar. A texture preview uses one decoder worker, which stops 30 s after the last preview.
- [`client/src/multi/tools.js`](client/src/multi/tools.js): one account's tool windows: the viewer's inventory, outfits, search and build windows (`ui/`).
  - Each window sees the agent through a wrapper that records the window's event listeners, so it can be thrown away cleanly.
  - Without a renderer, inventory and outfits get the avatar's attachment points and texture previews from a small stand-in.
- [`client/src/multi/accounts.js`](client/src/multi/accounts.js): saved accounts.
- [`client/src/mcp/`](client/src/mcp/): the MCP interface for AI agents: protocol, tools, texture uploads (JPEG 2000 encoding), and the page's side of the bridge. [`server/mcp.js`](server/mcp.js) and [`src-tauri/src/mcp.rs`](src-tauri/src/mcp.rs) carry requests to the page. See [docs/mcp.md](docs/mcp.md).
- [`client/src/ai/`](client/src/ai/): the AI chat, ported from [AIChat](../aichat/): engine, prompts, Grok calls, usage, storage and its window. [`server/ai-proxy.js`](server/ai-proxy.js) forwards a browser's calls to xAI. See [docs/ai-chat.md](docs/ai-chat.md).
- [`client/src/main.js`](client/src/main.js): the interface: sidebar, panels, dialogs, keys and mouse.
- The rest (`net/`, `session/`, `world/`, `render/`, `avatar/`, `audio/`, `ui/`) is the viewer's, with a few additions:
  - `Agent.setLowBandwidth()`, `answerFriendship()` and `requestBalance()`.
  - The renderer's `hydrate()` / `dispose()`, and a ResizeObserver so it follows its pane.
  - The per-session native UDP transport.

Not here: the viewer's `?demo` mode (an offline test region).
