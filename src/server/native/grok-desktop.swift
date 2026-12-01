// Drives the Grok Bot desktop app through macOS Accessibility so a message typed in the
// workbench is sent by the desktop itself (one process owns the session, nothing forks).
// It never activates the app unless a sidebar click cannot reach the agent and the
// official grokbot:// deep link is the only remaining way. It shows the agent, fills
// the composer and presses Send through the accessibility tree, then returns to the
// session that was on screen.
//
// The web area's AXTitle is always "Grok Bot" (the app name), even when another
// sidebar agent is open. Which agent is on screen is the chat pane's title / the
// conversation heading, not that web-area title. Using the shared show() would treat
// the main sidebar agent titled "Grok Bot" as already shown and type into whatever
// chat is actually visible.
//
//   grok-desktop send <title> <agentId> [steer]   (message text on stdin)
//   grok-desktop new <folder|->                  (first message on stdin; folder is ignored)
//   grok-desktop send-now <title> <agentId>      (no queue control: answers no_queue)
//   grok-desktop stop <title> <agentId>
//   grok-desktop answer <title> <agentId> <question> [<option>]
//   grok-desktop settings <title> <agentId>      (no menus: fails and sends nothing)
//   grok-desktop check / probe / inspect         (the shared driver)
//
// Grok Bot has no model, effort or permission menus. If --model / --effort / --mode is
// passed, the command fails and nothing is sent.
//
// Control marks used on this desktop (zh-CN / en): composer 提示词 / Prompt
// (`sand-prompt-field`); send 发送消息 / Send message (`sand-prompt-send`, only
// once the box has text — empty, the same seat is 发起语音聊天); new session
// 新建 Bot / New Bot. A generation-stop control was not found in the idle
// window or in the zh-CN strings. Locators live in profiles/grok.json.
// Needs Accessibility permission for the process that runs the workbench server.
//
// Compiled after src/server/native/ax-driver.swift.

func prompt() -> AXUIElement? { find("composer") }
func sendButton() -> AXUIElement? { sendButton("send") }
func stopButton() -> AXUIElement? { find("stop") }

let unsupported = "Grok Bot 桌面版没有可改的模型、推理强度或权限菜单，这次没有发送"
func refuseSettings() -> StepError? {
  if wanted["model"] != nil || wanted["effort"] != nil || wanted["mode"] != nil {
    return StepError(code: "no_settings", message: unsupported)
  }
  return nil
}

func openNewChat() -> StepError? {
  if prompt() != nil, sendButton() != nil || !(prompt().map(value) ?? "").isEmpty { /* composer may already be up */ }
  guard let new = find("newChat") else { return StepError(code: "no_new_page", message: "Grok Bot 侧栏里没有找到「新建 Bot」") }
  press(new)
  return until(6) { prompt() != nil } ? nil : StepError(code: "no_new_page", message: "没能在 Grok Bot 里打开新聊天")
}

let title = args.count > 1 ? args[1] : "", localId = args.count > 2 ? args[2] : "", steer = args.count > 3 && args[3] == "steer"
guard !title.isEmpty else { fail("usage", "缺少会话标题") }

// Chat pane / heading name of the agent on screen. Never the web-area title.
func conversationTitle() -> String {
  if let pane = find("chatPane") {
    let shown = name(pane)
    if !shown.isEmpty { return shown }
  }
  if let heading = find("conversationHeading") {
    let shown = name(heading)
    if !shown.isEmpty { return shown }
  }
  return ""
}

func sameAgent(_ shown: String, _ wanted: String) -> Bool {
  if shown.isEmpty || wanted.isEmpty { return false }
  if shown == wanted { return true }
  // The pinned main bot's sidebar row is "Grok Bot, 主 Bot" / "Grok Bot, Main Bot". That comma
  // suffix is the only form a name may carry: a bare prefix is another agent ("Report" is not
  // "Report v2"), and sending on it would put the message into a different chat.
  if shown.hasPrefix(wanted + ", ") || wanted.hasPrefix(shown + ", ") { return true }
  return false
}

func isThisAgent(_ wanted: String = title) -> Bool { sameAgent(conversationTitle(), wanted) }

func agentRows(_ wanted: String) -> [AXUIElement] {
  let rows = findAll("agentRow")
  return rows.filter { sameAgent(name($0), wanted) || label($0) == wanted || label($0).hasPrefix(wanted + ", ") }
}

func openAgent(_ wanted: String, _ id: String) -> Bool {
  if isThisAgent(wanted) { return true }
  let rows = agentRows(wanted)
  // One row answers to the name: press it. Several do: a press could open another chat, so only
  // the deep link (exact, by agent id) may settle which one is meant.
  if rows.count == 1, let row = rows.first {
    press(row)
    if until(4, { isThisAgent(wanted) }) { return true }
  }
  if !id.isEmpty, !setting("sessionLink").isEmpty {
    openLink(setting("sessionLink"), ["id": id, "localId": id])
    if until(4, { isThisAgent(wanted) }) { return true }
  }
  return false
}

let previous = conversationTitle()
func back() {
  guard !previous.isEmpty, !isThisAgent(previous) else { return }
  _ = openAgent(previous, "")
}

func showAgent() -> Bool { openAgent(title, localId) }

switch args.first {
case "settings":
  if let error = refuseSettings() { fail(error.code, error.message) }
  fail("no_settings", unsupported)
case "send":
  let text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
  guard !text.isEmpty else { fail("usage", "消息是空的") }
  if let error = refuseSettings() { fail(error.code, error.message) }
  guard showAgent() else { back(); fail("not_found", "没能在 Grok Bot 里打开这个会话") }
  let draft = prompt().map(value) ?? ""
  guard fill("composer", text, ready: "send") else {
    if let field = prompt() { setValue(field, draft) }; back()
    onScreen() ? fail("fill_failed", "没能把消息填进 Grok Bot 的输入框") : fail("hidden", "Grok Bot 的窗口不在屏幕上，这次没能把消息交给它：把窗口放到看得见的地方再发")
  }
  guard let send = sendButton() else {
    if steer { back(); fail("no_steer", "这一轮还在运行，Grok Bot 没有出现发送按钮，已改为排队") }
    back(); fail("no_send", "Grok Bot 没有出现发送按钮")
  }
  act(send, kAXPressAction as String)
  if heldBack() {
    if let field = prompt() { setValue(field, draft) }
    back()
    fail("no_send", "Grok Bot 没有出现发送按钮")
  }
  let cleared = until(5) { sendButton() == nil || stopButton() != nil || prompt().map(value)?.isEmpty == true }
  if cleared, !draft.isEmpty, let field = prompt() { setValue(field, draft) }
  back()
  out(["ok": true, "cleared": cleared, "restored": previous])
case "new":
  let text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
  guard !text.isEmpty else { fail("usage", "消息是空的") }
  if let error = refuseSettings() { fail(error.code, error.message) }
  func giveUp(_ code: String, _ message: String) -> Never { clear("composer"); back(); fail(code, message) }
  if let error = openNewChat() { back(); fail(error.code, error.message) }
  guard fill("composer", text, ready: "send") else { giveUp("fill_failed", "没能把消息填进 Grok Bot 的输入框") }
  guard let send = sendButton() else { giveUp("no_send", "Grok Bot 没有出现发送按钮") }
  act(send, kAXPressAction as String)
  if heldBack() { giveUp("no_send", "Grok Bot 没有出现发送按钮") }
  let started = until(10) { !current().isEmpty || stopButton() != nil }
  back()
  out(["ok": true, "started": started, "restored": previous])
case "send-now":
  back()
  fail("no_queue", "Grok Bot 没有排队中的「立即发送」按钮")
case "stop":
  guard showAgent() else { back(); fail("not_found", "没能在 Grok Bot 里打开这个会话") }
  guard let stop = stopButton() else { back(); fail("not_running", "这个会话在 Grok Bot 里没有在运行") }
  guard act(stop, kAXPressAction as String) == .success else { back(); fail("not_stopped", "没能按下 Grok Bot 的停止按钮") }
  var stopped = false
  for _ in 0..<12 { wait(); if stopButton() == nil { stopped = true; break } }
  back()
  stopped ? out(["ok": true]) : fail("not_stopped", "按了停止，但 Grok Bot 还在运行")
case "answer":
  guard args.count > 3 else { fail("usage", "缺少要回答的问题") }
  guard showAgent() else { back(); fail("not_found", "没能在 Grok Bot 里打开这个会话") }
  if let error = answerCard(question: args[3], option: args.count > 4 ? args[4] : nil) { back(); fail(error.code, error.message) }
  back()
  out(["ok": true])
default:
  fail("usage", "未知命令")
}
