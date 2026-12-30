# Technical documentation

How Jitteron Multiviewer works and how to use and configure it. For building and changing the code, see [Development](development.md).

<details>
<summary><b>Contents</b></summary>

- [How it works](#how-it-works)
- [The interface](#the-interface)
- [Accounts](#accounts)
- [Graphics: headless and 3D](#graphics-headless-and-3d)
- [Tools](#tools)
- [Chat, notices and teleports](#chat-notices-and-teleports)
- [Parcel music](#parcel-music)
- [RLV](#rlv)
- [Settings](#settings)
- [AI features](#ai-features)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Relay server](#relay-server)
- [Desktop app](#desktop-app)
- [Security and privacy](#security-and-privacy)

</details>

## How it works

The viewer itself (the protocol, world state, interface and 3D renderer) runs in a web page. A page cannot do everything a viewer needs: it has no UDP sockets, and login and capability servers don't allow cross-origin requests. Something outside the page has to do those parts:

- **Desktop app (Tauri 2):** the Rust side opens one UDP socket per account, makes HTTP requests through Tauri's HTTP plugin, and serves the MCP endpoint on `127.0.0.1`.
- **Browser:** a small Node relay server does the same over WebSocket and HTTP.

```mermaid
flowchart LR
  subgraph Page["Viewer page"]
    S1["Account session"]
    S2["Account session"]
    G["3D view (one account)"]
  end
  Page -- "UDP (desktop) / WS /ws/udp (browser)" --> Sims["Simulators"]
  Page -- "/api/login" --> Login["Login server (XML-RPC)"]
  Page -- "/api/cap, /asset" --> Caps["Capabilities and asset CDN"]
  Agent["AI agent"] -- "HTTP /mcp" --> Bridge["MCP endpoint<br/>(relay or desktop app)"]
  Bridge -- "WS /ws/mcp" --> Page
```

Each account is a separate session with its own agent, chat history, notices and tool windows. Only one account has the 3D renderer at a time. Its code (three.js, sound, RLV camera rules, the build window) loads the first time 3D is turned on.

## The interface

![The multiviewer with JitterBot selected and 3D on](screenshots/3d-view.png)

| Area | What it holds |
| --- | --- |
| **Sidebar** (left) | The accounts with their status, region, L$ balance and chips (**AI** when MCP is on, **3D** for the account with graphics, ♫ for the account streaming music). **Log in all**, **Log out all**, **+ Add account** and **Settings**. **«** folds it to a rail of initials. |
| **Toolbar** (top) | **Home**, **AI chat**, **Search**, **Map**, **Shape**, **Media**, **♫ Music** and volume, for the selected account. The selected account's name, place and balance are on the right. |
| **Main pane** | The 3D view, the view without graphics, or a tool window. **Home** closes the tool window. |
| **Right panel** | **Social**: Nearby, Friends, Groups, Notices. **Me**: Profile, Inventory, Outfits, AO. **World**: Teleport, Build, Info, RLV. |
| **Chat** (bottom) | Nearby chat and IM tabs for the selected account, the chat type (say, shout, whisper), and **All accounts**. |

Clicking the logo shows a blank page instead of the account's page. Click it again, or click an account, to bring the page back.

## Accounts

Add an account with **+ Add account** and change it with its ⚙ button (**Account…**).

![The account dialog for JitterBot](screenshots/account.png)

**Sign in**

- **Username** and **Password**. A remembered password is stored as the hash the login protocol sends (`$1$` + MD5), as desktop viewers store it. Without one, the viewer asks for the password at login.
- **Grid**: Second Life, Aditi, or any login URI. Through the relay, only the grids it allows (see [Relay server](#relay-server)).
- **Start at**: last location, home, or a region you name (`Region/128/128/30`).

**Bot options**

| Option | Default | Meaning |
| --- | --- | --- |
| Log in when the viewer starts | off | Needs a remembered password. |
| Reconnect after a dropped connection | on | Retries after 15 s, 30 s, 1 min, 2 min, then every 5 min. Not after a logout or a wrong password. |
| Accept teleports from my other accounts here | on | So **Offer TP** between your own accounts just works. |
| Also accept teleports from | — | Names or UUIDs, comma-separated. `*` accepts anyone. |
| Accept inventory offers automatically | off | |
| Enable RLV | off | From the account's next login. |
| Let AI agents use this account (MCP) | off | See [AI features](#ai-features). |

## Graphics: headless and 3D

Every logged-in account runs **without graphics**: no renderer, no texture or mesh downloads, and a lower bandwidth throttle. Without a renderer, the account's camera is kept just behind the avatar, so the simulator keeps sending what is around it.

![JitterBot without graphics](screenshots/headless.png)

Without graphics, the main pane shows:

- a **mini-map** (double-click to teleport within the region)
- the region, parcel, position, state, **balance** and number of avatars nearby
- a **move pad**

**Hover height** is along the bottom of the main pane, with and without 3D: it moves the avatar up to 2 m up or down, for everyone to see, like Firestorm's slider. It is kept for each account and sent again at login and in every new region. Until you set it here, the height set in another viewer is left alone.

**3D off / 3D on** in the main pane turns graphics on for the selected account. Only one account has them at a time. While another account has them, a banner offers **Show it** (go to that account) or **Move here** (move the 3D view to this account). The 3D view stops drawing while you look at a different account.

With 3D graphics you also get everything the viewer's 3D view has: HUD attachments (touch, drag), mouselook, scripts that take the mouse button, the right-click menu for objects, avatars and land (touch, sit, inspect, detach, debug info), and Firestorm's keys and menu shortcuts.

## Tools

Each account has its own tool windows, titled with its name. They hide while you look at another account and come back as you left them. A window opened from the toolbar replaces the one open before.

| Tool | Without 3D graphics | With 3D graphics |
| --- | :---: | --- |
| **Inventory** (<kbd>Ctrl</kbd>+<kbd>I</kbd>): folders, wear / attach / detach, rez, give, landmarks, notecard and script editor, texture preview, trash | ✓ | ✓, and items dragged onto the 3D view rez, wear, texture a face, teleport or play |
| **Outfits**: saved outfits and what is worn | ✓ | ✓ |
| **Search** (<kbd>Ctrl</kbd>+<kbd>F</kbd>): people, groups, places, land, events, classifieds | ✓ | ✓ |
| **World map**: tiles, teleport by double-click | ✓ | ✓ |
| **AO**: Firestorm AO sets from `#Firestorm/#AO` | ✓ | ✓ |
| **Shape**: hide the system avatar | ✓ | ✓, plus the shape sliders (local preview) |
| **Build** (<kbd>Ctrl</kbd>+<kbd>B</kbd>): create, select, move / rotate / scale, link, edit prims and faces | — | ✓ (the window comes and goes with the 3D view) |
| **♫ Music**: the parcel's music stream (start / stop, volume, copy or open the URL) | ✓ | ✓ |
| **Sound & media**: in-world sounds and parcel media | — | ✓ (they play for the account with 3D) |

![The world map](screenshots/world-map.png)

## Chat, notices and teleports

- **Chat**: nearby chat and IM tabs are kept per account. `/channel text` chats on a channel. **All accounts** sends nearby chat from every online account.
- **Nearby** (**Social → Nearby**): 📷 moves the 3D camera to an avatar (<kbd>Esc</kbd> or moving brings it back). A click on an avatar opens their profile. Its **Wearing** tab lists their attachments, and the lines under the name show their language (from the profile's Languages field, else guessed from the profile text) and known systems such as RLV and Mama Allpa. Those are recognised by the names and floating text of what is worn. Second Life doesn't send other people's HUDs, so a system that is only a HUD can't be detected.
- **Notices** (**Social → Notices**): script dialogs (`llDialog`, `llTextBox`), teleport offers and requests, friendship and inventory offers, URL offers and alerts, so each can be answered later. A notice for an account you aren't looking at shows a toast with **Show**.
- **Teleport** (**World → Teleport**): a region and coordinates, or a SLURL, or **Go home**. Tick **Teleport all online accounts** to send every account.
- **Bring others here**: teleports every other online account to where the selected one stands.
- **Info** (**World → Info**): network and object counts.

## Parcel music

One account streams parcel music at a time, with or without 3D graphics. **Start** in another account's ♫ Music window switches the stream to that account. The account streaming has a ♫ mark in the sidebar, and its stream follows it from parcel to parcel.

## RLV

RLV is per account (**Account… → Enable RLV**, from its next login). The RestrainedLove engine runs for every account, with or without graphics:

- Chat, IM, teleport, sit, outfit and inventory restrictions, `@accepttp` / `@tplure`, the `#RLV` shared folder and the replies on channels all work for headless accounts too.
- Camera, vision and `@setenv` restrictions apply to the 3D view.
- **World → RLV** lists the account's active restrictions.

## Settings

| Tab | What it holds |
| --- | --- |
| **3D graphics** | Renderer (WebGPU, falling back to WebGL 2), draw distance, texture size, detail, max particles, shadows, point lighting, environment, ambient occlusion, screen space reflections, mirrors, transparent water, PBR materials, floating text, your own name tag |
| **General** | The draw distance for accounts without graphics, 8 to 256 m (32 m by default). It sets how far around them the simulator sends objects. Shorter uses less bandwidth and memory. |
| **AI chat** | The AI chat settings every account uses unless it has its own: default xAI key, API address, models, reasoning effort, global context, prices; and the usage and cost of all accounts' AI calls, or one account's |
| **AI agents** | The MCP address, token and port, copy buttons and **New token** |
| **Chat logs** | Whether chat is saved, for which conversations (nearby chat, IMs, group chats, the viewer's own notes), a new file each day, and where |
| **Controls** | Keys and Firestorm-style shortcuts |

![Settings, 3D graphics tab](screenshots/settings-3d.png)

**Chat logs** are written as text files, one per conversation and one folder per account, with lines like `[2026/12/11 14:03]  Name: text`, as desktop viewers write them. They can be stored:

- **Desktop app:** in a folder on disk (by default `Documents/Jitteron Multiviewer/Chat logs`).
- **Browser:** in a folder you pick (Chrome and Edge), or inside the browser.

### The Rendered mark

While an account has the 3D view, a mark at the top right of the view says **Loading 12…** while textures, meshes or materials in view are still loading, and **✓ Rendered** once nothing has been loading or arriving from the simulator for a moment (never in the first 5 seconds after 3D starts). AI agents see the same flag (see [mcp.md](mcp.md)).

### Pictures and videos

While an account has the 3D view, two buttons on the view take a picture (**📷**, Ctrl+Shift+S) and start or stop a video recording (**⏺**, Ctrl+Shift+R). The **gallery** (**🖼**, Ctrl+Alt+G) shows the pictures and plays the videos of every account, newest first, and can download or delete them.

- The files are kept where the chat logs are, in the account's folder beside them, whether or not chats are being saved: `Snapshot 2026-12-21 14.03.05.jpg` and `Video 2026-12-21 14.03.05.webm`.
- A picture is the view at the size it is drawn, as JPEG or PNG (chosen in the gallery).
- A video is recorded by the browser's `MediaRecorder` (WebM; MP4 where that is all the WebView writes), with the in-world sounds unless that is switched off in the gallery. Parcel music and media are not recorded. The video is held in memory until recording stops, and recording ends by itself when the 3D view is turned off or moved.
- While another account is on screen the 3D view does not draw, so a recording shows a still picture until you go back.

## AI features

Both AI features are off for every account until you turn them on.

**AI agents (MCP).** Turn on **Account… → Let AI agents use this account (MCP)**. **Settings → AI agents** shows the address, the token (hidden until **Show**), the port in the desktop app, **Copy Claude Code command**, **Copy MCP configuration**, **New token** and the last tool used.

| Where the multiviewer runs | Address |
| --- | --- |
| Desktop app | `http://127.0.0.1:8082/mcp` (the port is in Settings) |
| Browser, Docker on this machine | `http://localhost:8081/mcp` |
| Browser, relay elsewhere | `https://<relay>/mcp` |

![Settings, AI agents tab](screenshots/ai-agents.png)

Every action an agent takes is written in the account's nearby chat, for example *AI agent: made a box "Cube"*. The full reference is in [mcp.md](mcp.md).

**AI chat (Grok).** Select an account, press **AI chat**, save an xAI key in **Settings → AI chat** (or **AI key** for this account only), and tick **AI chats in nearby chat as this account** and/or turn on **Answer IMs**. The full reference is in [ai-chat.md](ai-chat.md).

![AI chat, Behaviour tab](screenshots/ai-chat.png)

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> / arrows | Walk and turn (selected account, with or without 3D) |
| <kbd>E</kbd> / <kbd>C</kbd> | Up / down |
| <kbd>F</kbd> | Fly |
| <kbd>M</kbd> | Mouselook (3D) |
| <kbd>Ctrl</kbd>+<kbd>I</kbd> | Inventory |
| <kbd>Ctrl</kbd>+<kbd>F</kbd> | Search |
| <kbd>Ctrl</kbd>+<kbd>B</kbd> | Build (3D) |

Movement keys work when no text field has focus. **Settings → Controls** lists the rest.

## Relay server

In the browser, the relay does what a page cannot. Everything else it serves is the built client.

| Route | Purpose |
| --- | --- |
| `POST /api/login` | XML-RPC `login_to_simulator` (login servers have no CORS) |
| `GET /api/login-config` | The locked grid, when `VIEWER_LOGIN_URI` is set |
| `WS /ws/udp` | UDP circuits to simulators (browsers have no UDP) |
| `POST /api/cap` | Capability requests to simulators |
| `GET /asset/<param>/<id>.bin?src=<origin>` | Assets from a grid's asset CDN: the same URL for everyone, cacheable by browsers and a CDN |
| `GET /api/asset` | Assets through a session's own capability (bakes, OpenSimulator) |
| `GET /api/stream` | Parcel music and media streams, with CORS |
| `POST /mcp`, `PUT /mcp/upload/…`, `GET /mcp/file/…`, `WS /ws/mcp` | The MCP interface, carried to the viewer page |
| `/api/ai/…` | AI chat and speech (MCP `speech_create`) calls to xAI, for logged-in viewers only |
| `GET /health` | Health check |

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `MULTIVIEWER_PORT` | `8081` | Host port in `docker-compose.yml` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Where the relay listens |
| `LOGIN_URIS` | — | Login servers allowed besides Second Life and Aditi, comma-separated |
| `ALLOW_ANY_GRID` | `false` | `true` lets any login URI through. Only for a relay nobody else can reach. |
| `VIEWER_LOGIN_URI` | — | Locks the relay to one grid and hides the grid picker |
| `VIEWER_GRID_NAME` | `this grid` | Name shown for the locked grid |
| `VIEWER_CHANNEL` | `Jitteron Multiviewer` | Login channel |
| `VIEWER_VERSION` | `0.2.3.1` | Version sent at login |
| `ALLOW_PRIVATE_NETWORKS` | `false` | Let the relay reach private and loopback addresses (for example a local OpenSimulator grid) |
| `RELAY_ALLOW_HOSTS` | — | Specific private hosts to allow without opening the rest, comma-separated |
| `LOOPBACK_ALIAS` | — | For a grid on this machine that hands out `127.0.0.1`, send that traffic here (`host.docker.internal` in Docker) |
| `ASSET_CACHE_DIR` | `server/data/cache` (`/data/cache` in Docker) | Disk cache for textures and meshes |
| `ASSET_CACHE_MAX_MB` | `2048` | Size of that cache |
| `ASSET_ORIGINS` | — | Extra asset CDN origins, comma-separated |
| `MCP_ENABLED` | `true` | `false` switches off the MCP endpoint |
| `MCP_PUBLIC_URL` | — | The address agents should use, when a proxy in front changes it |
| `AI_PROXY_HOSTS` | `api.x.ai` | Hosts the AI chat's calls may go to through the relay |
| `STATIC_DIR` | `dist` | The built client |

Copy [`.env.example`](../.env.example) to `.env` to set them for Docker Compose.

> [!CAUTION]
> A successful login gives the browser a relay token for UDP and capability traffic. That is why the relay logs in only to the grids you allow. Don't set `ALLOW_ANY_GRID=true` or `ALLOW_PRIVATE_NETWORKS=true` on a relay other people can reach.

## Desktop app

The desktop app is built with Tauri 2. The page is the same as in the browser. The Rust side ([`src-tauri/src/`](../src-tauri/src/)) replaces the relay:

- [`lib.rs`](../src-tauri/src/lib.rs) keeps one UDP socket per session: `udp_open` returns an id, `udp_send` takes it in an `x-udp-id` header and `udp_close` takes it as an argument.
- [`mcp.rs`](../src-tauri/src/mcp.rs) is the MCP endpoint on `127.0.0.1` (port 8082 by default, set in Settings). Nothing listens unless at least one account has MCP on.
- [`chatlog.rs`](../src-tauri/src/chatlog.rs) writes chat logs to a local folder. It only writes, reads and searches chat log files.
- [`gallery.rs`](../src-tauri/src/gallery.rs) keeps pictures and videos in the same folder. It only touches files named and starting as the viewer's own pictures and videos do, and never replaces a file.

macOS needs version 11 or later and asks once for local network access when it connects to a grid on your LAN.

## Security and privacy

- **Passwords** are never stored in plain text: a remembered password is the MD5 hash the login protocol sends.
- **The relay** only reaches public hosts, unless you allow private ones, and only logs in to the grids you allow.
- **The MCP token** gives access to every account with MCP on while the viewer is open. **New token** revokes it.
- **AI chat** history and memory are stored on your device (IndexedDB). Through the relay, AI chat calls can only go to the hosts in `AI_PROXY_HOSTS`.
- **Chat logs** are off until you turn them on, and are written only where you choose.
- **Pictures and videos** are made only when you press the button or key, and are kept in the same place.
