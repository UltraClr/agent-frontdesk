# Grok Bot — channel table and progress

Engine id: `grok`. Desktop app: Grok Bot 1.4.0 (`com.anysphere.sand`), userData `~/Library/Application Support/Grok Bot` (Windows: `%APPDATA%\Grok Bot`).

A session in the workbench is one sidebar agent (one transcript replica). Sidebar sections are empty today, so chats sit in no project. Two signed-in account slots can exist; only the active `client-meta.account-slot` is listed. Account identifiers never go on the page, into logs, tests, or committed files.

## Channel table

| Action | Route | Path | Evidence | The three questions |
| --- | --- | --- | --- | --- |
| List / read history | Read-only files | `sand-client-persistence/*.blob` (base32 keys): `roster.last-roster`, `transcript.replicas.<agentId>`, `selection.last-agent`, `ui-agent-refs`, `sidebar.last-sections`, `weekly-usage.cache` | Filenames decode to those keys. Entries: `message` (user, and rarely assistant), `send-message` (`text` / `widget` / `attachment` / …), `event`, `notice`, `feedback`, `user-attachment`. Running: `message.isStreaming`. Question cards: `send-message` with `message.type === "widget"` (`prompt`, `options[{label,value}]`, `allowCustom`, `multiSelect`) and `widgetSkipped`. | n/a (read only, no writer) |
| Running / finished | Read-only files | Native field `message.isStreaming` (true = running). Not `dune-reliability/sessions/*.running.json` (telemetry heartbeat). | Inspected replicas; all settled messages were `isStreaming: false`. | n/a |
| Quota | Read-only files (desktop's last reading) | `weekly-usage.cache` (`percentUsed`, `nextResetMs`, `onDemand`, `grokPlanLabel`) | Present on the active account. No official local usage socket was found. Values are what the desktop last wrote, read at use time, never copied into tests or logs. | n/a |
| Open this chat in Grok Bot (header button) | A | `open` `grokbot://app/v1/agent?id=<url-encoded agent id>` | Renderer: `tx.buildUrl("agent", { id })`. Sibling scheme in the same bundle: `grokbot://app/v1/sidebar?automation=`. Info.plist registers `grokbot`. | Yes: the desktop handles the link. Yes: that chat is shown. No token. |
| Open a file | — | Not declared (`openFile: false`) | This desktop is not a folder-and-tabs coding IDE; no stable "open this path in the chat's tab" channel was found. | — |
| Send | C | Shared helper + `grok-desktop.swift` / `.cs`: open the agent (deep link or sidebar), fill the composer, press **Send message**. Native record (`message` role=user in that replica) decides success. | No public local send API: `lsof` shows no listen port on the Grok Bot process. `gateway.sendPrompt` is in-app RPC, not a socket. `sand-dev` HTTP (`devControlPort`, only with `hasDevCapability`) has no send route and is not listening on this machine. Cloud `hostGateway` would be a second writer and may need private tokens — not used. No window-to-window chat socket (Chromium SingletonSocket only; `.socket.sock` is window layout). | Yes: the desktop process sends. Yes: it should appear as the person's own composer send. No one else's token. Needs Accessibility (macOS) for the workbench server process. |
| Change model / effort / permissions, then send | — | Not declared. If the workbench still passes a model, effort, or permission mode, **do not send**. | No per-session model, effort, or permission field in roster or transcripts. `ui-layout.temperatureScale` is unused. Composer menus for these were not found. `permissionMode` / `modelPicker` strings in the asar are not a session setting we can set. | Cannot change what is not there; refusing to send is required. |
| Steer (插话) | C, else queue | Same helper `send` with `steer`: fill the composer while a turn is running and press **Send message**, if that control is still offered. If Send is gone and only **Stop generation** is there, do not invent a join: the TypeScript side returns `fallback: 'queue'`. | The desktop accepts a new user message in a thread; there is no proven "join this native execution" API and no Claude-style "Send now" queue control in the asar (`promptInput` has `send` / `stop` / dictation only). | If Send is available: desktop process, visible as the person, no foreign token. Otherwise not sent as a steer. |
| Stop | C | Helper presses **Stop generation** (`promptInput.stop` in the desktop's English strings). | Same as send: no `interruptAgentRun` socket. Button label from the renderer (`promptInput.stop: "Stop generation"`). | Yes if the button is found and the record leaves `isStreaming`. |
| Queue / Send now | — | No desktop queue control found. `send-now` answers `no_queue`. Steer that cannot join falls back to the workbench queue. | `promptInput` has no queue / "Send now" string. | — |
| New chat | C | Helper presses **New chat**, then sends the first message in the composer. The new session is the new roster row if one appears, otherwise the agent whose transcript gained the creation marker. | `createAgent` / `startFreshConversation` exist only as in-app RPC. Label: `新建 Bot` / `New Bot`. One agent still has one replica, so a "fresh conversation" on the same agent is the same session id. | Yes if the helper completes and the replica shows the message. |
| Answer a question card | C | Helper `answer`: `answerCard` with the widget `prompt` and the option **label** (or Skip). | Cards are `send-message` / `widget`. Official `respondToWidget` is in-app only. | Yes if the card is found on screen and the record shows the answer. |
| Dictation | — | Not declared. | The desktop has in-app Dictate (`promptInput` dictation actions). No PCM stream interface for the workbench mic was found, and we will not use private tokens to reach one. | — |

This machine's UI is zh-CN. Locators prefer language-stable DOM classes, with Chinese names and English names as fallbacks. Live `probe` / `inspect` (2026-12-01, window on-screen): sidebar `sand-agents-sidebar` (1), chat pane `sand-chat` / `AXLandmarkMain` (1; its AXTitle is the agent name), conversation heading `sand-conversation-heading` (1), composer `sand-prompt-field` named 提示词 / Prompt (1), composer dock `sand-chat-input-dock` (1), send seat `sand-prompt-send` (1; idle name 发起语音聊天), send 发送消息 / Send message (0 while the box is empty — the seat only takes that name after text is entered), new chat 新建 Bot / New Bot (1), stop 停止生成 / Stop generation (0 while idle), agent rows `sand-agent-item` (all sidebar agents). `differ` is empty.

The web area's AXTitle is always "Grok Bot" (the app name), even when another sidebar agent is open, and its AXURL is the app's renderer `index.html`, not the agent id. The shared `show()` would therefore treat the pinned main sidebar agent titled "Grok Bot" as already on screen and type into whichever chat is actually visible. The Grok helper no longer uses that web-area title: it confirms the chat pane / heading, clicks the `sand-agent-item` row (the main bot's row is "Grok Bot, 主 Bot"), and only then fills the composer. The official `grokbot://` deep link is a fallback if the row cannot be confirmed. After a send it restores the previously visible agent the same way.

## Stages

| Stage | Status |
| --- | --- |
| 1. Read-only visible (list, read, usage, Open in Grok Bot) | Done on an isolated preview (`http://127.0.0.1:4130`), not the person's instance on 4190. Official deep link was verified live (`isDesktopActive` became true on the target, then the previously visible chat was restored). |
| 2. Send and live | Done. A short prompt was sent into the sidebar agent titled **Grok Bot** and appeared in that agent's native replica as a user `message`; the desktop reply was recorded as `send-message` text. A first helper send earlier had gone to the focused **frontdesk** chat because of the web-area title bug; that was not counted as a successful walkthrough. After the helper fix, the short send did not land in frontdesk or any other chat, and no new sidebar agent was created. |
| 3. Stop, steer, queue | Partial. A follow-up "Count to 30…" user message and a steer prompt were both recorded in the same **Grok Bot** session; the steer got a short native reply. At the moment of steer/stop the local replica did not show the session as running (`message.isStreaming` was not observed), and pressing stop failed with "这个会话在 Grok Bot 里没有在运行". Mid-generation stop was **not verified**. `send-now` is `no_queue`. Steer that cannot find Send still falls back to the workbench queue. |
| 4. Settings follow the message | Not applicable — no menus. A send that requested a model change returned `SETTINGS_BLOCK` and added no turns in any session (verified live). |
| 5. New chat | Locator is 新建 Bot / New Bot (a real new sidebar agent). It was not pressed in the walkthrough. |
| 6. Cards and files | Cards parse from `send-message` / `widget`. The walkthrough session had only already-completed historical cards; no live unanswered card appeared, so answering a card was not verified. Files are not declared. |
| 7. Look | Plugin `look` + `--kit-*` skin only; character from the installed app icon (stand-in SVG if missing). |

## Not done, and why

- Route A/B send, stop, steer, new, answer: no external interface; these go through the shared helper (route C).
- Model / effort / permission menus: not present on this desktop; a requested change blocks send.
- `openFile`, attachments on send, `cwd`, `dictation`: no channel that meets the three questions.
- Mid-turn "Send now": no such control; steer becomes the workbench queue when Send is not offered.
- Mid-generation **Stop** was not verified live: the stop control is not on the idle window, was not found in zh-CN strings, and did not appear during the walkthrough at the moment `interrupt` was called.
- Live **answer a question card** was not verified: no unanswered card was on screen during the walkthrough.
- A first live send (prompt: "Reply with ok only, do not use any tools") went into the already-focused **frontdesk** session and got a short reply there. That was a helper bug (web-area title "Grok Bot"), not a completed walkthrough. After the fix, later test prompts went only to the sidebar agent titled **Grok Bot**.

## Shared-layer gaps

- The shared driver's `current()` / `show()` uses the web area title. On this desktop that title is the app name, so an engine-specific `showAgent` was written instead of changing `ax-driver.swift`.
- After a user `message` is written, the assistant `send-message` can appear a moment later. A trailing recent user message with no reply is now treated as running (and an old one as settled) so the workbench does not mark the turn completed too early. This is in the Grok parser, not the shared contract.
- Server-facing Chinese strings need English entries in the shared `reportTexts` dictionary; Grok's errors were added there. The plugin catalog test lists built-in engine ids in rail order and now includes `grok`.

## What still needs the person

- Accessibility is already granted for this Grok Bot-parented helper. A workbench started from Terminal may still need the same permission for that parent process.
- The person's workbench on port 4190 was left alone: Grok was not enabled there, and `.frontdesk.json` was not rewritten. After they restart or run a workbench they choose, they should enable **Grok Bot** from the agent rail's "+".
- Test messages: no new sidebar Bot was created. Short walkthrough turns remain in the existing pinned agent titled **Grok Bot**. The earlier misdirected prompt remains in the **frontdesk** chat. They can delete those turns if they want.
- Windows helper sources were written but not exercised on this Mac.

## Verification (2026-12-01, Asia/Shanghai)

- Isolated preview on `http://127.0.0.1:4130` with `BRIDGE_SETTINGS_FILE=/tmp/frontdesk-grok-dev.json` and `GROK_SKIP_HELPER=1` was reused for read-only checks, then closed after the hand-over. Live helper commands used `env -u GROK_SKIP_HELPER`.
- Unit tests in `test/grok.test.ts` pass (10). `npm run build` and `npm run check` (typecheck + build) pass. Full `npm test` passes the Grok, catalog, and report-text tests added or updated for this work. One existing failing test in `test/claude.test.ts` ("with the desktop closed a signed-in CLI…") is from other uncommitted work and was not changed here.
- Live SETTINGS_BLOCK: a send that requested a model change was refused with the block message; turn counts in the target and in frontdesk were unchanged; session count stayed 7.
- Live send into **Grok Bot** (not frontdesk): a very short prompt appeared in that replica as role=user; the assistant reply was later present as `send-message` text; frontdesk gained no new test prompt; no new session appeared.
- Live steer: the steer prompt was recorded as a user message in the same **Grok Bot** session and received a short native reply. The session was not observed as running at that moment, so this is a same-thread follow-up, not a proven mid-generation join.
- Live stop: not verified (helper reported the session was not running). The control 停止生成 / Stop generation was not pressed. The voice control 停止 was not clicked.
- Open in Grok Bot: `grokbot://app/v1/agent?id=<urlencoded id>` set `isDesktopActive` on the target; the previously visible frontdesk session was then restored the same way. No message was sent during restore.
- New Bot was not pressed.
- The person's instance on port 4190 was not reconfigured and grok was not enabled there.
