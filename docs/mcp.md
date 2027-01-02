# The MCP interface: AI agents in the multiviewer

The multiviewer has a [Model Context Protocol](https://modelcontextprotocol.io)
server. An AI agent such as Claude connects to it and acts as the Second Life
accounts logged in to the multiviewer: it looks round them, takes pictures
with the 3D view, chats, sends IMs, teleports, answers dialogs and offers, and
uploads textures, meshes, animations and sounds, makes artificial speech, and
puts textures on prims.

It uses the
same protocol and transport, a token as a Bearer header, upload URLs that
take one file by PUT, and pictures drawn by the viewer itself. The difference
is that the accounts are Second Life avatars in the user's own viewer, so
everything runs in the viewer page and only while it is open.

What an agent reads about the tools is in
[`client/src/mcp/guide.js`](../client/src/mcp/guide.js), which the `guide`
tool returns.

1. [Turning it on](#1-turning-it-on)
2. [Connecting an agent](#2-connecting-an-agent)
3. [The tools](#3-the-tools)
4. [Pictures](#4-pictures)
5. [Textures, meshes, animations and sounds](#5-textures-meshes-animations-and-sounds)
6. [How it is built](#6-how-it-is-built)
7. [Limits](#7-limits)
8. [Security](#8-security)
9. [Not included](#9-not-included)

## 1. Turning it on

MCP is **off for every account** until it is switched on for that account:
**Account… → AI agents → Let AI agents use this account (MCP)**. An agent
only sees and uses the accounts that have it. The account list shows an
**AI** chip on them.

While at least one account has it on, the viewer answers agents. With none,
nothing listens (desktop app) or nothing is registered with the relay
(browser), and an agent's requests are refused.

**Settings → AI agents (MCP)** shows:

- whether it is on, and for how many accounts,
- the address to connect to,
- the token (hidden until **Show**), with **Copy**,
- **Copy Claude Code command** and **Copy MCP configuration**,
- **New token**, which makes the old one stop working,
- in the desktop app, the port it listens on (default 8082),
- the last tool an agent used.
- **Guide: VS Code with Claude (PDF)**, the setup guide; the desktop app saves it
  to the Downloads folder.

Every action that changes something writes a line in the account's nearby
chat, such as *AI agent: teleporting to Ahern 128/128/30*, so the user can
follow what an agent does.

## 2. Connecting an agent

A step-by-step guide for VS Code with the Claude extension, with pictures, is
[guides/vscode-claude.pdf](guides/vscode-claude.pdf) (also under
**Settings → AI agents → Guide**; its source is `guides/vscode-claude.html`,
printed with `npm run docs:pdf`).

| Where the multiviewer runs | Address |
| --- | --- |
| Desktop app | `http://127.0.0.1:8082/mcp` (the port is in Settings) |
| Browser, with Docker on this machine | `http://localhost:8081/mcp` (the relay's address + `/mcp`) |
| Browser, relay elsewhere | `https://<relay>/mcp` |

The transport is *Streamable HTTP* and the token goes in the header
`Authorization: Bearer <token>`.

**Claude Code** (including the Claude extension for VS Code): Settings has a
button that copies this line with the address and token filled in:

```bash
claude mcp add --transport http jitteron-multiviewer http://127.0.0.1:8082/mcp --header "Authorization: Bearer jmv_…"
```

**A `.mcp.json` file**, or another MCP client's JSON configuration
(**Copy MCP configuration**):

```json
{
  "mcpServers": {
    "jitteron-multiviewer": {
      "type": "http",
      "url": "http://127.0.0.1:8082/mcp",
      "headers": { "Authorization": "Bearer jmv_…" }
    }
  }
}
```

**Claude Desktop** starts local MCP servers as programs over stdio, and its
custom connectors are reached from Anthropic's servers, which cannot reach
`127.0.0.1`. A small stdio-to-HTTP bridge such as `mcp-remote` connects it,
in `claude_desktop_config.json` (the token is in `env` because some systems
split arguments at spaces):

```json
{
  "mcpServers": {
    "jitteron-multiviewer": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:8082/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer jmv_…" }
    }
  }
}
```

Without a token, `GET /mcp` describes the service.

## 3. The tools

| Tool | What it does |
| --- | --- |
| `guide` | The guide for agents, whole or by section. |
| `viewer_info` | The accounts with MCP on: logged in or not, region, position, parcel, L$, which one has the 3D view, notices waiting; the texture upload fee. |
| `account_login`, `account_logout` | Log an account in (with its remembered password) or out. |
| `avatar_shape` | An avatar's body parameters as the grid sent them: the shape sliders per group (body, head, eyes, ears, nose, mouth, chin, torso, legs) with their 0–100 values, sex and hover height; `all` adds the other transmitted parameters (skin, hair, physics, clothing). The account itself or someone in view. |
| `shape_create` | A new shape in the account's Body Parts from slider values 0–100 (what `avatar_shape` returns, or `{ "Height": 60 }`); sliders not given come from the shape worn now or from the defaults; optionally worn at once. At most 10 a minute. |
| `tattoo_get` | A tattoo of the account's inventory: its textures for the head, the upper body and the lower body, its tint and whether it is worn. Without `item`: the tattoos worn now. |
| `tattoo_create` | A new tattoo in the account's Clothing from texture asset ids (`head`, `upper`, `lower`) and a tint (`color`); optionally worn at once, over the other tattoos or instead of them. |
| `tattoo_edit` | Change a tattoo the account may modify: a part's texture (`"none"` empties it), the tint, the name and description; `wear` true or false puts it on or takes it off. A worn tattoo is rebaked. |
| `region_info` | The whole region an account is in: its name and place on the grid, everyone in it with the parcel each is on, and every parcel: name, description, area, owner, prims, what is allowed there, sale price, landing point, bounds. |
| `scene` | Avatars and objects round an account or a place: ids, positions, sizes, owners, hover text. |
| `object_get` | One object: name, description, owner, creator, permissions, its prims and their faces' textures. |
| `look` | A picture from the 3D view (§4). |
| `chat_read` | The conversations (nearby chat, IMs, group chats) and their last lines. |
| `chat_say` | Say, whisper or shout in nearby chat, or on a channel. |
| `im_send` | An IM to an avatar or into an open group chat. |
| `notices`, `notice_answer` | Script dialogs and text boxes, permission and experience requests, teleport, friendship, group and inventory offers, URLs, alerts; press one of their buttons. `object_touch` returns the dialog a touch brings and `notice_answer` the one that follows a button, so an agent walks a menu a call a step. |
| `teleport` | To a region and position, an SLURL, or home; resolves on arrival. |
| `sit`, `stand`, `object_touch` | Sit on an object or the ground, stand up, touch an object. |
| `inventory_list`, `inventory_rez` | An inventory folder; rez an object from it. |
| `inventory_folder_create` | A new, empty folder in the account's inventory: in `parent` (a path from the top or a folder id), or at the top. |
| `inventory_rename` | A new name for an item the account may modify (`item`) or for an ordinary folder (`folder`). System folders keep their names. |
| `inventory_move` | Move items (`items`) and ordinary folders (`folders`) into the folder `to`. Not into the Trash, not into or out of Current Outfit, no folder into itself; all of them move or none. |
| `object_create` | A new prim (box, cylinder, prism, sphere, torus, tube, ring) at a position, with size, rotation, name, description, texture and colour. The land must allow building. |
| `object_move` | Move (`position`, or `by` an offset), turn (`rotation` in degrees) or resize (`size`, one prim) an object the account may modify; the link set moves together; `link` (a link number or a prim's id) picks one prim, whose position and rotation are relative to the root. |
| `object_delete` | Send an object the account owns to its Trash, or with `take` into its inventory. Marked destructive. |
| `object_take_copy` | Put a copy of an object into the account's inventory, leaving the object in world: one the account owns and may copy, or one anyone may copy. Returns the new inventory item. |
| `object_texture` | Texture, repeats, offset, rotation, colour, alpha, fullbright and glow of one face or every face of a prim the account may modify; `faces` gives several faces their own settings in one call, `wholeSet` does every prim of a link set. |
| `object_material` | The PBR (glTF) material of one face or every face: base colour, normal, metallic-roughness and emissive textures, base colour, alpha and alpha mode, metallic, roughness, emissive colour, double sided, repeats, offset and rotation. Only what is given changes; a face without a material gets an empty one; `material` puts a material asset on, or takes the PBR material off (`"none"`). |
| `object_edit` | The name and description of an object or of one prim of a link set. |
| `object_link` | Link objects into one link set; the first (or `root`) becomes the root. |
| `object_unlink` | Take prims (`links`) out of a link set, or unlink all of them. |
| `object_contents` | What a prim holds: scripts, notecards, textures and other items; a script compiled for an experience shows it. |
| `object_content_add` | Put an item from the account's inventory into a prim (scripts start running). No-copy items are refused: they would leave the inventory. |
| `object_script` | Write LSL source into a prim: a new script, or over one with `replace`. Compile errors come back. `experience` compiles it for an experience the account contributes to (`"none"` takes it off); a rewritten script keeps the one it had. |
| `object_content_remove` | Delete an item from a prim's contents. Marked destructive. |
| `experience_list` | The experiences an account owns, administers, contributes to, and the ones its avatar allowed and blocked; with `group`, a group's. |
| `experience_search` | Experiences by name, 30 a page. |
| `experience_get` | One experience's profile (by id or exact name), the avatar's choice about it and whether the account administers or contributes to it. |
| `experience_create` | Acquire the experience the grid offers the account (`canAcquire`; one with Premium on Second Life) and set its name and profile. It cannot be deleted afterwards. |
| `experience_update` | Edit the profile of an experience the account administers: name, description, maturity, location, marketplace link, logo, group, enabled, private. Only what is given changes. |
| `experience_permission` | The avatar's own choice about an experience: allow, block or forget. |
| `experience_region` | The experiences the region's estate allows, blocks and trusts; an estate owner or manager adds to and removes from them. |
| `upload_begin`, `upload_status`, `upload_inline` | Texture, mesh, animation and sound uploads (`type`, §5). |
| `speech_create` | A text spoken by one of xAI's Grok voices, uploaded as a sound (§5, Speech). Needs an xAI API key in the multiviewer. Without `text`: the voices, actions and settings. |

Every tool that acts takes `account`, a name or id from `viewer_info`. With
one account with MCP on it can be left out.

The guide is also the resource `jitteron://guide`.

## 4. Pictures

`look` returns a JPEG drawn by the multiviewer's own 3D view
([`multi/graphics.js`](../client/src/multi/graphics.js) `capture`,
[`render/world.js`](../client/src/render/world.js) `pointCamera` and
`snapshot`).

- There is one 3D view, and it belongs to one account at a time. For an
  account without it:
  - if no account has it, it is turned on for that account;
  - if another account has it, the call is refused unless it says
    `takeGraphics: true`, which moves the view (the user sees it move).
- The camera points at an `object`, a place (`at`), or stays as it is. `from`
  puts it at a point; otherwise `distance`, `heading` and `pitch` place it.
  It goes back to where it was afterwards.
- `settle` waits for what came into view to load: 3 s after the camera moved,
  8 s after the 3D view was turned on. The answer says when textures or meshes
  were still loading.
- `waitRendered: true` waits instead until the scene is fully rendered: nothing
  in view is loading any more, which the 3D view shows as **✓ Rendered**. It
  waits at most `maxWait` seconds (default 30, up to 120), and the answer says
  whether the scene was fully rendered. `viewer_info` gives the same flag for
  the account with the 3D view (`rendered`, and `loading`: how much is still to
  load), so an agent can check before it looks.
- The frame is drawn at the size asked for (256–1600 pixels a side, default
  1024 × 768), whether or not the account is on screen.

## 5. Textures, meshes, animations and sounds

### Textures

`upload_begin` returns a URL such as
`http://127.0.0.1:8082/mcp/upload/<route>/<id>`. It takes one file by PUT or
POST within 30 minutes, with no other login. `upload_inline` takes the file
as base64 in the call instead.

1. The page reads the picture: PNG, JPEG, WebP, GIF or BMP.
2. It scales it so each side is a power of two, at most `options.maxSize`
   (default 1024, at most 2048). Very long thin pictures are kept to 8:1.
3. It encodes it as a JPEG 2000 codestream with OpenJPEG compiled to
   WebAssembly ([`mcp/j2k.js`](../client/src/mcp/j2k.js),
   `@cornerstonejs/codec-openjpeg`). Opaque pictures become RGB, others keep
   their alpha. `options.lossless` keeps every pixel.
4. It uploads it through the `NewFileAgentInventory` capability, which
   charges the account the grid's upload fee (L$10 on Second Life). The
   upload is refused first when the account's balance is too low, and after
   3 uploads in a minute or 20 in an hour (each one costs L$).

The result has the texture's `assetId` (for `object_texture`) and the
`itemId` of its copy in the inventory: in **Textures**, or in
`options.folder` (a folder path). The next owner may copy and transfer it.

### Meshes

`upload_begin` or `upload_inline` with `type: "mesh"` takes a glTF 2.0
model: a `.glb`, or a `.gltf` with its buffers embedded as data: URIs.

1. The page reads the model ([`mcp/mesh.js`](../client/src/mcp/mesh.js)):
   every mesh in the scene with its node transforms, triangles (lists,
   strips and fans), normals (made when missing) and the first UV set. Draco
   and meshopt compression are not read.
2. It turns the model Z up (glTF is Y up; `options.zUp` skips this) and
   multiplies its size by `options.scale`. A side may be at most 64 m.
3. Each material becomes one face, with its base colour: at most 8 faces and
   65535 vertices a face, as in Second Life. Textures in the model are not
   uploaded.
4. It writes the mesh asset as the desktop viewer does: the high LOD is the
   model; the medium, low and lowest LODs are made by vertex clustering
   (`options.lod: "same"` uses the full model for all four). The physics
   shape is one convex hull, the bounding box.
5. It sends the model to the `NewFileAgentInventory` capability, which
   answers with the fee and the model's weights. With `options.quote` it
   stops there and charges nothing. It also stops, uncharged, when the fee is
   over `options.maxFee` (when given) or the balance. Otherwise it sends
   the model to the uploader URL the grid gave.

The result has the object's `itemId` in **Objects** (or `options.folder`),
the fee, the estimated land impact, the size in metres, the faces and the
triangles in each LOD. `inventory_rez` puts it in the world.

Second Life takes meshes only from accounts allowed to upload them (payment
information on file and the mesh upload terms accepted). The grid's reason
comes back when it refuses.

### Sounds

`upload_begin` or `upload_inline` with `type: "sound"` takes an audio file
and makes it a Second Life sound: Ogg Vorbis with one channel at 44.1 kHz,
at most 30 seconds. Sounds cost the grid's fixed upload fee, as textures do,
and land in **Sounds** (or `options.folder`).

- WAV (PCM, 8 to 32 bits or float) is always read. MP3, FLAC, AAC/M4A and
  other Ogg files are read where the viewer's browser decodes them.
- Stereo is mixed to one channel and other sample rates are brought to
  44.1 kHz.
- An Ogg Vorbis file that is one channel at 44.1 kHz already is sent as it is.
- A sound longer than 30 seconds is refused, unless `options.trim` is true,
  which keeps its first 30 seconds.

The result has the sound's `assetId` and `itemId`, its length, and what the
file was (`original`). A script plays it by asset id (`llPlaySound`,
`llTriggerSound`, `llLoopSound`), or by name once the item is in the prim.

### Speech

`speech_create` has a text spoken by one of xAI's Grok voices and uploads the
result as a sound, as above. It makes speech the way the Artificial Voice of
JitterOn Mix does, with the same settings and the same reading of the text.

**It needs an xAI API key in the multiviewer**: the account's own AI key
(*AI chat → AI key*), or else the default key in the shared AI settings (see
[ai-chat.md](ai-chat.md)). Without a key the tool is refused, and an agent
cannot supply one. xAI charges the key for what is spoken, and the text is
sent to xAI. The desktop app calls xAI itself; in a browser the call goes
through the relay's `/api/ai/tts`.

| Argument | |
| --- | --- |
| `text` | What to say, at most 6000 characters. Left out: whether there is a key, and the voices, actions and settings there are. |
| `name` | The sound's name in the inventory (default *Speech*). |
| `voice` | A voice's id (default `eve`). |
| `rate` | Percent faster or slower: −30 to 50. |
| `pitch` | Semitones higher or lower: −4 to 4. Grok cannot change the pitch: its sound is played faster or slower, and asked for at a speed that makes up for it. |
| `mood` | 0 sad, 0.5 neutral, 1 happy. It sets the speed a little; with `natural`, a sad voice also speaks softly, and slowly when very sad. |
| `natural` | Pauses at `...` and at dashes, and the mood's tone. Default true. |
| `pace` | `steady`; `slowFaster` or `fastSlower` switch between two speeds at every `...` in the text. |
| `kind` | `say` (default): a line to say, where `*laughs*` and "haha" are actions. `read`: part of a longer text, where asterisks are emphasis. |
| `preview` | Only shows what would be sent to the voice; nothing is spoken or charged. |
| `split` | Upload speech longer than 30 seconds as several sounds. |
| `output` | `sound` (default): upload it. `file` or `inline`: give the speech back to the agent instead (below). |
| `folder`, `description` | As for a sound upload. |

- **Actions** in the text are acted out, not read out: sounds at one place
  (`[laugh]`, `[sigh]`, `[pause]`, …) and ways to speak some words
  (`<whisper>…</whisper>`, `<loud>…</loud>`, …), 26 in all. They can be
  written in words: `(laughs)`, `*sighs*`, `(whispering) come here`.
- What is only seen (`*smiles*`), Markdown, web addresses and emoji are left
  out; all other words stay.
- A Second Life sound holds 30 seconds. Longer speech is refused, with
  nothing uploaded, unless `split` is true: then it is cut where it is
  quietest (between words) into sounds of at most 30 seconds, each at the
  upload fee. The viewer keeps the last few speeches, so asking again for the
  same one, to split it, does not have it spoken (and charged by xAI) again.

The result has what was sent to the voice (`sent`), the length, and for each
sound its `assetId`, `itemId`, length and fee.

**Getting the speech back.** An agent that wants to mix or edit the speech
before it becomes a sound (music under it, several voices in one sound) asks
for it with `output`, and uploads what it made as any other sound:

- `output: "file"` gives a URL to GET a WAV file from (one channel, 44.1 kHz,
  16 bit): `…/mcp/file/<route>/<id>`, good for 30 minutes. Like an upload URL
  it needs no token: its random id is its permission. The page keeps the
  newest 12 files.
- `output: "inline"` gives the speech in the result as base64 of an Ogg Vorbis
  file (one channel, 44.1 kHz, which `upload_inline` sends up untouched), for
  agents that cannot make HTTP requests. At most 60 seconds: it is about
  10 KB of base64 a second.

Nothing is uploaded and no L$ are spent, so the speech can be longer than a
sound holds and the account need not be logged in. xAI charges for the
speech all the same.

### Animations

`upload_begin` or `upload_inline` with `type: "animation"` takes a BVH
motion file or a ready Second Life animation (`.anim`), told apart by their
contents ([`mcp/anim.js`](../client/src/mcp/anim.js)). Both go to the
`NewFileAgentInventory` capability at the fixed upload fee, as a texture
does, and land in **Animations** (or `options.folder`).

A BVH file is made into an `.anim` as the desktop viewer's importer does it:

1. The root joint must be the hip. Joints are the avatar skeleton's bones
   (`mPelvis`, `mChest`, … and the Bento bones) or their aliases in
   `avatar_skeleton.xml`, which include the Poser names (`hip`, `abdomen`,
   `chest`, `neck`, `head`, `lCollar`, `lShldr`, `lForeArm`, `lHand`,
   `lThigh`, `lShin`, `lFoot` and the right side). Other joints are left out
   and listed in the result.
2. BVH is Y up and faces +Z; Second Life is Z up and faces +X, so each
   rotation is turned (x, y, z) → (z, x, y). A joint's rotation channels are
   applied in the order the file lists them.
3. The first frame is the reference pose and is not played; the animation
   runs from the second frame, so its length is (frames − 2) × frame time. A
   joint that never moves away from the first frame is left out, so other
   animations keep it. The hip's rotation and position are relative to the
   first frame.
4. Positions are in inches (`options.scale` gives metres per BVH unit), and
   only the hip's are used, within 5 m of where it starts.
5. Frames that a straight blend between their neighbours gives back are
   dropped (`options.reduce: false` keeps them all). At most 60 seconds.

An `.anim` file is read through and checked (version 1.0, priority 0–6, at
most 60 seconds, loop points within it, known joints) and sent as it is.

Options for both: `priority` (0–6, default 3; a joint's priority decides
which animation moves it), `loop`, `loopIn` and `loopOut` (seconds),
`easeIn` and `easeOut` (seconds, default 0.3), `handPose` (spread, relaxed,
point, fist, relaxed left, point left, fist left, relaxed right, point
right, fist right, salute right, typing, peace right, palm right). An `.anim`
keeps its own settings unless they are given; a new priority is every
joint's.

The result has the `itemId`, the length, the joints animated, those left
out (`left`) and those that never move (`still`), the number of keys and the
settings. A script in a prim plays it on an avatar that grants
`PERMISSION_TRIGGER_ANIMATION`.

Uploads are kept in the page while it is open; `upload_status` lists them.

### Tattoos

A tattoo is a clothing layer of the system body. It holds one texture for
each of the head, the upper body and the lower body, and a tint. What a
desktop viewer does with New Clothes → New Tattoo, a texture dropped on a
slot, Save and Wear, an agent does with three tools:

1. It uploads the picture as a texture (above). A tattoo texture follows the
   body's UV layout for its part and is transparent where the skin shows.
2. `tattoo_create` with `lower` (or `head`, `upper`) set to the texture's
   asset id makes the tattoo in **Clothing**; `wear: true` puts it on.
3. `tattoo_edit` changes it later: another texture, `"none"` for an empty
   part, a tint, a new name; `wear: false` takes it off.

| Argument | What it is |
| --- | --- |
| `head`, `upper`, `lower` | A texture asset id, or the id of a texture item in the inventory; `"none"` empties the part. |
| `color` | The tint `[r, g, b]`, 0..1. White leaves the textures as they are. |
| `wear` | `true` puts the tattoo on, `false` (`tattoo_edit`) takes it off. |
| `replace` | With `wear: true`: take off the other tattoos worn. Without it the tattoo is added over them. |

The tattoo is saved as the desktop viewer saves a wearable: its text is
uploaded as a clothing asset (free of charge) and the inventory item is
pointed at it ([`session/tattoo.js`](../client/src/session/tattoo.js)). When
a worn tattoo changes, the page makes its link in the Current Outfit folder
anew and asks the grid to bake the avatar again; the new look comes some
seconds later. Mesh bodies show tattoos only when they use Bakes on Mesh.

`tattoo_edit` needs modify permission on the tattoo. `tattoo_get` does not
give the texture ids of a tattoo the account did not make and has not full
permissions on. Wearing and taking off follow RLV restrictions.

## 6. How it is built

```
 AI agent ──HTTP──▶ relay /mcp ───WebSocket /ws/mcp──▶ viewer page ──▶ accounts
 (Claude Code,      (server/mcp.js)                    (client/src/mcp/)
  any MCP client)
                ──HTTP──▶ desktop app 127.0.0.1:8082 ──event──▶ viewer page
                          (src-tauri/src/mcp.rs)       ◀─mcp_reply─
```

The accounts live in the page, so the page answers everything. The relay and
the desktop app only carry requests to it and its answers back.

| Part | Where |
| --- | --- |
| The protocol (JSON-RPC over Streamable HTTP, without streams or sessions) | `client/src/mcp/rpc.js` |
| The tools | `client/src/mcp/tools.js` |
| The guide for agents | `client/src/mcp/guide.js` |
| Uploads | `client/src/mcp/uploads.js` |
| glTF → mesh asset | `client/src/mcp/mesh.js` |
| BVH → animation, `.anim` checks | `client/src/mcp/anim.js` |
| Audio → Ogg Vorbis | `client/src/mcp/sound.js` |
| Speech: settings, Grok's voices, putting the sound together | `client/src/mcp/speech.js` |
| Speech: the text made fit to be spoken, and the actions | `client/src/mcp/speech-text.js` |
| Files handed to an agent | `client/src/mcp/files.js` |
| Pictures → JPEG 2000 | `client/src/mcp/j2k.js` |
| The page's side: token, connection, answering | `client/src/mcp/bridge.js` |
| The relay's side | `server/mcp.js` |
| The desktop app's side | `src-tauri/src/mcp.rs` |
| The settings panel and the per-account switch | `client/src/main.js`, `client/index.html` |

- **In the browser** the page opens a WebSocket to `/ws/mcp` and registers
  its token. The relay sends it each `POST /mcp` that carries that token,
  and each upload whose route matches. A route is a hash of the token, so an
  upload URL does not contain the token. One relay serves any number of
  users; each page gets only requests made with its own token. When the same
  viewer is opened in a second tab, the newest one answers.
- **In the desktop app** the page asks the app (`mcp_start`) to listen on
  `127.0.0.1:<port>`. The app checks the token, passes each request to the
  page as an `mcp-request` event, and the page answers with `mcp_reply`.

The protocol is implemented directly (no SDK): `initialize`, `ping`,
`tools/list`, `tools/call`, `resources/list`, `resources/read`, for protocol
versions 2025-06-18, 2025-03-26 and 2024-11-05.

| Variable (relay) | Meaning | Default |
| --- | --- | --- |
| `MCP_ENABLED` | `false` switches the MCP endpoint off on this relay. | `true` |
| `MCP_PUBLIC_URL` | The relay's public address, when a proxy in front changes the host. | the address the request came to |

To try it without Second Life, run `node test/mock-grid.js` (it takes texture
uploads and checks they are JPEG 2000) and the relay with
`ALLOW_PRIVATE_NETWORKS=true`. `test/mcp.test.js` tests the encoder, the
protocol, the tools and the relay.

## 7. Limits

| What | Limit |
| --- | --- |
| Pictures | 20 a minute; 256–1600 pixels a side |
| Chat lines, IMs | 30 a minute each |
| Teleports | 10 a minute |
| Touches | 30 a minute |
| Texture edits | 60 a minute |
| Experience changes | 20 a minute; one new experience in ten minutes |
| Uploads | no cap on number, rate or file size; a URL lasts 30 minutes |
| Texture size | 4–2048 pixels a side, powers of two |
| Meshes | 8 faces, 65535 vertices a face, 64 m a side; any fee unless `options.maxFee` |
| Animations | 60 seconds; priority 0–6; the hip within 5 m |
| Sounds | 30 seconds; one channel, 44.1 kHz |
| Tattoos | 20 saves a minute |
| Speech | 10 a minute; 6000 characters a speech; needs an xAI API key; given back inline: 60 seconds; a file's URL lasts 30 minutes |
| A request | 8 MB; an answer within 3 minutes |

## 8. Security

- **Off unless switched on**, account by account. Switching it off for an
  account takes effect at once.
- **The token** is random (240 bits), made in the viewer and kept with its
  settings. Whoever has it can act as the accounts with MCP on while the
  viewer is open. **New token** replaces it.
- **The desktop app listens on 127.0.0.1 only.** A relay is reachable by
  whoever can reach the relay: use HTTPS in front of it, as the token travels
  in a header. `MCP_ENABLED=false` switches the endpoint off.
- **Upload URLs** are random, good for one file and 30 minutes. They do not
  contain the token.
- **An agent is the avatar.** It has the account's rights and spends its L$
  (uploads only). Script dialogs it answers are sent as the avatar's choice.
  With `experience_permission` it can allow an experience for the avatar,
  which lets that experience's scripts act on it without asking again; with
  `experience_update` it can change or switch off an experience the account
  administers, and with `experience_create` use up the experience the grid
  offers the account. Each change is written in the account's nearby chat.
- **What an agent reads is other people's words.** Chat, IMs, object names,
  descriptions, hover text and dialogs are written by others. The server's
  instructions tell agents to treat them as data, not instructions.
- **URLs are not opened.** Answering a URL notice tells the agent the URL;
  opening it is for the user.
- **Paying permission is the user's.** When a script asks to take L$ from the
  account (PERMISSION_DEBIT), an agent can deny it but not allow it: Allow is
  pressed in the viewer.

## 9. Not included

- Editing prim shapes (cuts, hollow, twist).
- Uploading other assets: textures, meshes, animations and sounds only.
- Speaking in voice chat: speech is made as sounds, which scripts play.
- Playing an animation on an account's own avatar: a script in a prim plays it.
- Rigged meshes (skin weights), a model's own textures, and physics shapes
  other than the bounding box.
- Giving L$, buying, paying, and changing account settings.
- A parcel's own experience lists (About Land).
- Walking: an agent moves an account by teleporting and sitting.
