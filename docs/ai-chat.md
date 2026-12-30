# AI chat (Grok)

The multiviewer has [AIChat](../../aichat/)'s AI built in. Switched on for an account, Grok
takes part in nearby chat **as that avatar**: it hears what is said around it, decides when to
speak (or waits to be named), and answers in local chat. Everything works as in AIChat — the
same reply rules, the same rolling buffer and memory, the same prompts and prompt-cache layout,
the same usage and cost accounting — with two differences:

- AIChat hears through an attachment someone wears and speaks with the attachment's name.
  Here the AI hears the account's own nearby chat and speaks as the avatar.
- AIChat keeps its chats on a server (Postgres). Here each account's chat lives in the
  viewer's own storage (IndexedDB) on your device, and you are both the user and the admin.

It is off for every account until you switch it on.

## Using it

1. Open **Settings → AI chat** and save an xAI API key there: every account uses it unless
   it has its own (saved in its AI chat window under **AI key**). Get one at [console.x.ai](https://console.x.ai): sign in, add credits under
   Billing, then API Keys → Create API key.
2. Select an account, press **AI chat** in the toolbar, and tick **AI chats in nearby chat as this account**, and/or turn on **Answer IMs** in the
   **IMs** tab. The account list shows a green **Chat AI** chip on
   accounts where it is on.

The window has the same tabs as AIChat:

| Tab | What it holds |
| --- | --- |
| **Chat** | The live transcript of what the AI hears (lines beyond the listen distance in grey, objects in yellow, the AI's own lines in green). **Say** speaks in local chat as the avatar; the AI sees that as its own line. **AI reply** makes it answer the conversation now. |
| **Behaviour** | AI name, character and instructions, when to reply, trigger and stop words, listen distance, who can trigger it, follow-up window, cooldown, max reply length, model and reasoning effort, web search, chat from objects with include / ignore filters. |
| **IMs** | Answer IMs on/off, who it answers (everyone, friends, or listed names), hand-over time, history kept per person, memory size, a per-hour limit per person, and **People**: everyone it has talked with, with the conversation and that person's memory (editable, **Update memory now**, **Forget this person**). |
| **Memory** | Buffer size, memory on/off, memory limit, the memory itself (editable), **Update memory now**, **Clear buffer**, **Start over**. |
| **AI key** | This account's own xAI key (optional). |
| **Usage** | Calls, tokens (with the share served from xAI's prompt cache), reasoning tokens, web searches, response times and cost, for this account or all accounts, per call type, model and account, and the newest calls. |

**Settings → AI chat** holds what every account shares: the default key, API base URL,
default model and effort, memory model, global context, prices and clearing the usage log.
An account's own key (**AI key**) and model (**Behaviour**) override them. Below that is the
same usage report, for all accounts or any one of them.

Lines you type in the viewer's own chat bar as that avatar count too: like AIChat's "say as
the AI", the AI sees them as its own words.

## How it decides to speak

As in AIChat:

- **Let the AI decide** (default): every heard line gives the model the choice; it answers
  `[skip]` to stay quiet, unless it was named, in which case it must answer.
- **Only when named**: it answers only when its name or a trigger word is said.
- **Every message**: it answers everything.
- The first word of the AI name always triggers it. The AI name defaults to the avatar's
  first name.
- **Follow-up window** (90 s): after someone talks to the AI, their next lines count as talking
  to it too.
- **Stop words** end the conversation: it stays quiet, whatever the mode, until named again,
  and a reply on its way when the stop word came is dropped.
- **Cooldown** (4 s): the least time between two replies; a reply due earlier waits.
- Lines are collected for 1.5 s before a reply, so a burst gets one answer.
- **Listen distance** (20 m): lines from farther away are kept but greyed, never sent to the
  AI and never summarized. Lines from a neighbouring region count as in range.
- **Who can trigger it**: everyone, or "only me" — your accounts in this viewer and the names
  you list.
- Chat from objects is ignored unless **Include chat from objects** is on; then the include
  list (empty = all) and ignore list (wins) apply to object names.

## IMs

With **Answer IMs** on, the AI answers instant messages sent to the account, much like Bots'
IM agent. It only answers; it never starts a conversation.

**Switching it on and off.** Every IM with one person has a bar on top saying what the AI
does there, with one button:

| The bar says | Button |
| --- | --- |
| AI answers *Ada* for you (green; the IM tab shows an **AI** mark) | **Stop AI for Ada** |
| AI is writing to *Ada*… | **Stop AI for Ada**: the reply on its way is dropped at once |
| You're answering *Ada* yourself: the AI waits *n* more minutes (yellow) | **Let AI answer now**, **Stop AI for Ada** |
| AI is off for *Ada*. You answer yourself. (grey) | **Let AI answer Ada** |
| The AI doesn't answer IMs on this account. | **Set up AI for IMs…** |

Off for a person is remembered (with the account's AI settings, across reloads and restarts)
until you switch it on again; while off, the AI neither reads nor answers their IMs. The
**IMs** tab has the same on/off switch per person under **People**, and the main **AI answers
IMs as this account** switch, which takes effect as soon as you click it. **Memory &
settings** in the bar opens that person there.

- **One conversation per person.** Each person has their own history (the newest lines, 40
  by default) and their own memory. When the history grows past its size, the oldest lines
  are folded into that person's memory, so it remembers them across sessions without
  mixing people up. The character, instructions, model and key are the account's.
- **Human pacing.** IMs that arrive close together are answered together; it waits a moment,
  shows "typing…" before each line for as long as typing it takes at the account's
  **Typing speed** (IMs tab; 40 words per minute by default, at most 30 s a line), pauses
  briefly between lines, and sends long replies as several lines.
- **Who it answers.** Everyone, friends only, or a list of names. It never answers the
  viewer's own accounts (no AI-to-AI loops), group chats, objects, offline IMs, busy
  replies or system messages. A reply of `[skip]` sends nothing.
- **Hand-over.** When you send an IM to someone yourself, the AI stays quiet with that person
  for the hand-over time (10 minutes by default); your lines go into its history as its own.
- **Limits.** At most 30 replies per person per hour by default; past that it stops and
  shows why. A failed delivery stops it answering that person until they write again.
- AI replies show in the IM tab as "Name (AI)".

## History and context

Exactly as AIChat:

- The newest **buffer size** lines (default 60) go to the model word for word; the AI's own
  lines as assistant turns, everyone else's as `Name: text`.
- Older lines leave the buffer in batches of 20 % of it (at least 5), never one by one, so the
  start of the transcript stays the same from call to call and xAI's prompt cache keeps
  hitting. The calls of one account carry its id as `x-grok-conv-id` (and as
  `prompt_cache_key` on web searches) so they reach the server holding its cache.
- With memory on, each batch is folded into the **memory** by the memory model: a short list
  of what matters (people, ongoing topics, promises, events), most important first, cut to the
  **memory limit** (default 200 lines, 0 = none). If a summary fails it is retried after a
  minute, keeping up to twice the buffer meanwhile. **Update memory now** folds the whole
  buffer in at once and keeps it.
- The system prompt holds only what is stable: who the AI is (name, character, the avatar it
  speaks as), how to talk in Second Life chat, when to speak, web search rules, then the
  **global context** (which overrides everything above it), then the memory. What changes on
  every call — the time, who has been talking, "you were addressed" or "your choice" — rides
  in a short note on the newest turn only.
- Replies are cleaned the same way: `[skip]` means silence, a leading `Name:` is removed,
  lines that are only `(…)` or `[…]` are dropped, markdown and citation marks are stripped,
  and the reply is cut to the max length at a sentence end where it can.

## Models, keys and web search

- Models and reasoning efforts come from the same Grok catalog as AIChat
  ([`client/src/ai/grok.js`](../client/src/ai/grok.js)); **Load models from xAI** adds what your
  key offers. The effort is only sent to models that take one.
- An account uses its own key if it has one, else the default key. Unlike AIChat, an
  account's model, effort and web search apply with either key: there the admin pays for the
  shared key, here both are yours.
- **Web search** uses Grok's Web Search tool through the Responses API. Each search is billed.
- Cost is what xAI reports per call (`cost_in_usd_ticks`), else an estimate from the prices
  you enter in Settings → AI chat.

## Where things are kept

- Each account's settings, buffer, memory and own key: IndexedDB (`jitteron-ai`) in the
  viewer's page, on this device. Removing an account removes its AI chat.
- IM conversations and per-person memory: the same IndexedDB, under `im:<account>:<person>`.
- The shared settings, including the default key: the viewer's settings in localStorage.
- The usage log: IndexedDB, the newest 20 000 calls.
- Keys are only ever sent to xAI.

## How calls reach xAI

- **Desktop app**: straight to `https://api.x.ai/v1` (native HTTP).
- **Browser**: xAI's API cannot be called from a web page (CORS), so the page posts to the
  relay's `/api/ai/chat/completions`, `/api/ai/responses` or `/api/ai/models`, which forwards
  the call with your key ([`server/ai-proxy.js`](../server/ai-proxy.js)). It only serves pages
  with a logged-in account (a live relay token), only those three endpoints and the two for
  speech (`/api/ai/tts` and `/api/ai/tts/voices`, for the MCP tool `speech_create`:
  [mcp.md](mcp.md)), and only HTTPS hosts in `AI_PROXY_HOSTS` (default `api.x.ai`). It
  neither stores nor logs keys, chat or speech.
  The AI only runs while its account is online, so there is always a token.

## Code

- [`client/src/ai/engine.js`](../client/src/ai/engine.js): `AiService` (shared settings,
  usage, one chat per account) and `AiChat` (hearing, deciding, replying, compacting memory),
  ported from AIChat's `server/engine.js`, `chats.js`, `ai/keys.js` and `ai/settings.js`.
- [`client/src/ai/prompts.js`](../client/src/ai/prompts.js), [`llm.js`](../client/src/ai/llm.js),
  [`usage.js`](../client/src/ai/usage.js), [`grok.js`](../client/src/ai/grok.js): AIChat's
  prompts, Grok calls, usage accounting and model catalog.
- [`client/src/ai/store.js`](../client/src/ai/store.js): storage.
- [`client/src/ai/ui.js`](../client/src/ai/ui.js): the window.
- [`test/ai.test.js`](../test/ai.test.js): the tests.
