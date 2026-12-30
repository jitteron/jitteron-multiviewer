<p align="center">
  <img src="client/icons/logo.png" alt="Jitteron Multiviewer logo" width="96" height="96">
</p>

<h1 align="center">Jitteron Multiviewer</h1>

<p align="center">
  <strong>Run several Second Life accounts at once, with 3D for one of them when you need it.</strong><br>
  A viewer for bots and alts, with AI agents and AI chat built in.
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#ai-features">AI features</a> ·
  <a href="#desktop-app">Download</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="docs/technical.md">Technical docs</a> ·
  <a href="docs/development.md">Development</a>
</p>

![JitterBot in the multiviewer with 3D graphics on and the Teleport panel open, next to two other accounts running without graphics](docs/screenshots/3d-view.png)

## Why a multiviewer?

A normal viewer runs one avatar and renders everything around it. To run a few bots or alts you would need several full viewers, and each one uses a lot of CPU, GPU and bandwidth.

Jitteron Multiviewer logs in **every account without graphics**: no renderer, no texture or mesh downloads, and a lower bandwidth throttle. When you want to see what an account sees, turn **3D on** for that one account. Turning it on for another account moves the 3D view there, and the first account goes back to running headless.

It runs as a **desktop app** (Windows, macOS, Linux) or in the **browser** with a small relay server.

## Features

| | |
| --- | --- |
| 👥 **Many accounts, few resources** | Accounts run headless. **Log in all** signs in every account with a remembered password, three seconds apart. |
| 🧊 **3D for one account at a time** | Turn graphics on for the account you're looking at. A banner offers **Show it** or **Move here** while another account has them. |
| 🔔 **Notices** | Script dialogs, text boxes, teleport offers, and friendship and inventory offers wait per account until you answer. A toast tells you when an account in the background gets one. |
| 💬 **Chat and IMs per account** | Nearby chat and IM tabs for every account, `/channel` chat, and **All accounts** to speak from every online avatar at once. |
| 🧭 **Move the whole group** | **Bring others here** teleports your other accounts to the selected one. **Teleport** sends one account or all of them to a region, coordinates, a SLURL or home. |
| 🎒 **The viewer's tools** | Inventory, outfits, search, world map, Firestorm AO, shape, build tools, and parcel music and media, with separate windows for each account. |
| 🤖 **Bot options** | Log in at startup, reconnect after a dropped connection, accept teleports from your own accounts, and accept inventory offers automatically. |
| 🔗 **RLV** | The RestrainedLove engine runs for every account, with or without graphics. |
| 📝 **Chat logs** | Nearby chat, IMs and group chats saved as text files, one folder per account, as desktop viewers write them. |
| 📷 **Pictures and videos** | Take pictures and record videos of the 3D view. They are saved beside the chat logs, and the gallery shows the pictures and plays the videos. |

> [!TIP]
> The movement keys (<kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd>, arrows, <kbd>E</kbd>/<kbd>C</kbd>, <kbd>F</kbd> to fly) work for the selected account even without graphics.

## Screenshots

<table>
  <tr>
    <td width="50%">
      <a href="docs/screenshots/headless.png"><img src="docs/screenshots/headless.png" alt="JitterBot without graphics: mini-map, region, parcel, position, balance and the move pad"></a>
      <p align="center"><sub><b>Without graphics.</b> The mini-map, position, parcel, balance and a move pad.</sub></p>
    </td>
    <td width="50%">
      <a href="docs/screenshots/world-map.png"><img src="docs/screenshots/world-map.png" alt="The world map window for JitterBot"></a>
      <p align="center"><sub><b>World map.</b> Double-click to teleport, or use <b>Find me</b>.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <a href="docs/screenshots/account.png"><img src="docs/screenshots/account.png" alt="The account dialog for JitterBot: sign in, grid, connection, offers, RLV and AI agents"></a>
      <p align="center"><sub><b>Account options.</b> Bot behaviour, RLV and AI agents are set per account.</sub></p>
    </td>
    <td width="50%">
      <a href="docs/screenshots/ai-chat.png"><img src="docs/screenshots/ai-chat.png" alt="The AI chat window for JitterBot, Behaviour tab"></a>
      <p align="center"><sub><b>AI chat.</b> Character, when to reply, and trigger and stop words.</sub></p>
    </td>
  </tr>
</table>

> [!NOTE]
> The example account in these screenshots is **JitterBot**. The other accounts' names, places and balances, and secrets such as tokens, are blurred.

## AI features

There are two ways to use AI. Both are **off** until you switch them on for an account.

### AI agents (MCP)

The multiviewer is a [Model Context Protocol](https://modelcontextprotocol.io) server. An AI agent such as Claude connects to it and acts as the accounts you allow:

- **See:** people and objects nearby, the details of any object, and pictures taken with the 3D view.
- **Act:** chat, send IMs, teleport, sit and stand, touch objects, and answer dialogs and offers.
- **Build:** create, move, link and texture prims, upload textures, meshes (glTF), animations (BVH or .anim) and sounds (WAV, Ogg, MP3), manage their contents, and write LSL scripts.
- **Speak:** have a text spoken by one of xAI's Grok voices, with laughs, whispers and a rate, pitch and mood of your choosing, and uploaded as a sound. This works only with an xAI API key entered in the multiviewer (the same key as for AI chat); xAI charges for it.

New to it? [Setting up VS Code with Claude](docs/guides/vscode-claude.pdf) (PDF) walks through it step by step; it is also linked from **Settings → AI agents**.

To connect Claude Code to the desktop app, copy the token from **Settings → AI agents** and run:

```bash
claude mcp add --transport http jitteron-multiviewer http://127.0.0.1:8082/mcp \
  --header "Authorization: Bearer <token>"
```

**Copy Claude Code command** in the same tab copies this with your token filled in.

<a href="docs/screenshots/ai-agents.png"><img src="docs/screenshots/ai-agents.png" alt="Settings, AI agents tab: address, hidden token, port, and the copy buttons" width="720"></a>

> [!IMPORTANT]
> An agent only sees the accounts you switch on under **Account… → Let AI agents use this account (MCP)**. Every action it takes is written in that account's nearby chat. Keep the token secret: whoever has it can act as those accounts while the viewer is open. **New token** makes the old one stop working.

More in [docs/mcp.md](docs/mcp.md).

### AI chat (Grok)

Switch on **AI chat** for an account and Grok takes part in nearby chat **as that avatar**. It can also answer IMs, keeping one conversation and one memory for each person.

- **When it speaks:** it decides for itself, waits to be named, or answers everything. You can also set trigger and stop words, a follow-up window, a cooldown and a listen distance.
- **Its own character:** each account has its own instructions, settings and memory, and optionally its own xAI key.
- **Memory:** the newest lines are kept word for word and older ones are folded into a summary you can edit.
- **Usage:** calls, tokens, cache hits, response times and cost for every call.

> [!NOTE]
> AI chat needs an xAI API key from [console.x.ai](https://console.x.ai). The chat history and memory stay on your device.

More in [docs/ai-chat.md](docs/ai-chat.md).

## Get started

### Desktop app

Download the latest version:

| System | Download |
| --- | --- |
| **Windows** (x64) | [Installer](https://github.com/jitteron/jitteron-multiviewer/releases/latest/download/Jitteron-Multiviewer-windows-x64-setup.exe) · [Portable .exe](https://github.com/jitteron/jitteron-multiviewer/releases/latest/download/Jitteron-Multiviewer-windows-x64-portable.exe) |
| **Linux** (x64) | [.deb](https://github.com/jitteron/jitteron-multiviewer/releases/latest/download/Jitteron-Multiviewer-linux-amd64.deb) · [.rpm](https://github.com/jitteron/jitteron-multiviewer/releases/latest/download/Jitteron-Multiviewer-linux-x86_64.rpm) · [.AppImage](https://github.com/jitteron/jitteron-multiviewer/releases/latest/download/Jitteron-Multiviewer-linux-x86_64.AppImage) |

Older versions and release notes are on the [Releases](https://github.com/jitteron/jitteron-multiviewer/releases) page. You can also build the app yourself ([Development → Desktop app](docs/development.md#desktop-app-tauri-2)); there is no download for macOS, so on a Mac you build it ([Development → macOS](docs/development.md#macos)).

### Browser, with Docker

Run the published image:

```bash
docker run -p 8081:8080 -v jitteron-multiviewer-cache:/data ghcr.io/jitteron/jitteron-multiviewer:latest
```

Or build it from the sources:

```bash
docker compose up --build
```

Open <http://localhost:8081>. The relay logs in only to Second Life, Aditi and the grids you allow. See [Technical docs → Relay server](docs/technical.md#relay-server) for its settings.

### First steps

1. Click **+ Add account**, enter the username and password, and pick a grid.
2. Click **Log in**. For several accounts, use **Log in all**.
3. Select an account and click **3D off** to turn graphics on for it.

## Documentation

| Document | What's in it |
| --- | --- |
| [Technical docs](docs/technical.md) | The interface, account options, tools, keys, settings, the relay server and its environment variables, and security |
| [Development](docs/development.md) | Setup, scripts, tests, the mock grid, how the code is organised, and building the desktop app and Docker image |
| [AI agents (MCP)](docs/mcp.md) | Connecting an agent, the tools, pictures, textures, limits and security |
| [AI chat (Grok)](docs/ai-chat.md) | Setup, reply rules, memory, IMs and usage |

---

<sub>Second Life® is a trademark of Linden Research, Inc. Jitteron Multiviewer is not affiliated with or endorsed by Linden Lab.</sub>
