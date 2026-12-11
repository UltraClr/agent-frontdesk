// Drives the Codex desktop app (ChatGPT.app in Codex mode) through macOS Accessibility, so a new
// chat started in the console is started by the desktop itself: its own app-server owns the
// thread from the first turn on, and nothing else ever holds the thread's writer lock.
//
//   codex-desktop new <project|-|:none>   (first message on stdin: the desktop's New chat page
//                                          sends it; a project named here is picked in the page's
//                                          project menu first, ":none" works outside every project,
//                                          "-" keeps what the page has picked)
//   codex-desktop settings <title>        (changes a chat's model and effort in the desktop, sends nothing)
//   codex-desktop stop <title>            (presses the chat's own Stop while its turn runs)
//   codex-desktop resume <title>          (presses the chat's own Resume: after a stopped turn the desktop
//                                          holds the chat's queue until the person lets it go on)
//                                         (both for a desktop whose windows have no router to ask: codex-desktop.ts)
//   codex-desktop new-shown               (what the New chat page's model button shows now, e.g.
//                                          "GPT-6.1 Sol Medium": a new chat runs with it; nothing is picked)
//   codex-desktop check / probe           (the shared driver's: src/server/native/ax-driver.swift)
//
// new and settings take --model <name> --effort <level>, named as the console names them
// ("GPT-6.1-Sol", "high"); the profile (src/server/native/profiles/codex.json) says what the desktop
// calls each level. Whatever differs from what the composer shows is picked in the desktop's own
// model menu before anything is sent, so the desktop shows and keeps it.
//
// Compiled after src/server/native/ax-driver.swift. Seen on the real app, also off screen: presses open
// its menus; the effort is a slider row ("Power") moved with the arrow keys, and while the menu is
// open its status line says where it is ("GPT-6.1 Sol Standard, 2 of 5.").

func norm(_ text: String) -> String { text.lowercased().replacingOccurrences(of: "-", with: " ").trimmingCharacters(in: .whitespaces) }
// The catalog calls a custom model "GPT-6.2 Sol · ReeliverseAPI 3". The desktop menu drops the
// "GPT-" and keeps the provider: "6.2 Sol · ReeliverseAPI 3". Some rows also omit the provider.
func modelNames(_ model: String) -> [String] {
  let full = norm(model)
  var names = [full]
  let parts = full.components(separatedBy: " · ")
  let core = parts[0].trimmingCharacters(in: .whitespaces)
  let provider = parts.dropFirst().joined(separator: " · ")
  if !core.isEmpty && !names.contains(core) { names.append(core) }
  if core.hasPrefix("gpt ") {
    let short = String(core.dropFirst(4)).trimmingCharacters(in: .whitespaces)
    if !short.isEmpty && !names.contains(short) { names.append(short) }
    if !provider.isEmpty {
      let withProvider = short + " · " + provider
      if !names.contains(withProvider) { names.append(withProvider) }
    }
  }
  return names
}
func modelMenu() -> AXUIElement? { find("modelMenu") }
// "Change project: <name>" while the page has a project, "Choose project" while it has none.
func projectMenu() -> AXUIElement? { find("projectMenu") ?? find("projectChooser") }
// What the closed model button says: "<model> <effort>", e.g. "GPT-6.1 Sol Medium".
func shownLabel() -> String { modelMenu().map(name) ?? "" }  // only while no menu is open
func shows(model: String) -> Bool {
  let shown = norm(shownLabel())
  return modelNames(model).contains { shown == $0 || shown.hasPrefix($0 + " ") }
}
let effortNames = profile["effortNames"] as? [String: String] ?? [:]
let effortSteps = profile["effortSteps"] as? [String: String] ?? [:]
// The button names its level with one of the profile's words. Two levels can share a suffix
// ("Extra High" ends with " High"), so only the longest word the button ends with names it:
// "… Extra High" is xhigh, never high. A desktop in another language ends with none of them
// and is left to the slider's place.
func shows(effort label: String) -> Bool {
  let shown = shownLabel()
  return effortNames.values.filter { shown.hasSuffix(" " + $0) }.max { $0.count < $1.count } == label
}
// The model menu's rows. "Select model" opens the models and the effort's slider row is "Power":
// the profile's "selectModelRow" and "effortRow" find them by what the page declares for them
// (the row's own class, the arrow keys), whatever the desktop's language calls them.
func selectModelRow() -> AXUIElement? { find("selectModelRow") ?? item(setting("selectModelItem")) }
func powerRow() -> AXUIElement? { find("effortRow") ?? item(setting("effortItem")) }
// The levels from the lowest up, as the console names them: a level's place on the slider.
let effortOrder = settings("effortOrder")
// The open menu's status line, read only while the menu is open.
func effortStatus() -> String { every { attr($0, "AXSubrole") as? String == "AXApplicationStatus" }.flatMap { within($0) { role($0) == "AXStaticText" } }.map(value).joined() }

struct Stop: Error { let code: String, message: String }
// Picks what was asked for where the composer shows something else. Throws why it stopped;
// nothing has been sent either way.
func applySettings() throws -> [String] {
  var changed: [String] = []
  if !wanted.isEmpty { for _ in 0..<10 { if modelMenu() != nil { break }; wait(0.2) } }
  // Held on to: while its menu is open the page hides the button from the tree.
  guard wanted.values.contains(where: { !$0.isEmpty }) else { return changed }
  guard let button = modelMenu() else { throw Stop(code: "no_model_menu", message: "Codex 桌面版的输入框下面没有模型菜单") }
  let menu = { () -> AXUIElement? in button }
  defer { close(menu) }
  if let model = wanted["model"], !model.isEmpty, !shows(model: model) {
    guard open(menu) else { throw Stop(code: "no_model_menu", message: "没能打开 Codex 桌面版的模型菜单") }
    guard let select = selectModelRow() else { throw Stop(code: "no_model_menu", message: "Codex 桌面版的模型菜单里找不到选模型的入口") }
    press(select)
    var choice: AXUIElement?
    let names = modelNames(model)
    // The model list opens as its own window, and Codex draws a row as a menu item or a radio
    // button. The catalog name is longer than the row ("GPT-6.2 Sol · ReeliverseAPI 3" / "6.2 Sol").
    func modelChoices() -> [AXUIElement] {
      let windows = (attr(appRoot, "AXWindows") as? [AXUIElement]) ?? []
      let roots = windows.isEmpty ? [root()] : windows
      return roots.flatMap { box in within(box) { role($0) == "AXMenuItem" || role($0) == "AXRadioButton" } }
    }
    // The menu may write a row a little differently from the catalog: the provider with or without
    // its space ("ReeliverseAPI 3" / "Reeliverse API 3"), the model without its "GPT-", a trailing
    // note. A row that carries the model's own words and, where one does, the provider's, is it; the
    // shortest such row wins, so "6.2 Sol" is chosen over "6.2 Sol Extended".
    let core = names[0].components(separatedBy: " · ")[0]
    let short = core.hasPrefix("gpt ") ? String(core.dropFirst(4)) : core
    let provider = names[0].components(separatedBy: " · ").dropFirst().joined(separator: " · ")
    let tight = provider.replacingOccurrences(of: " ", with: "")
    func loose(_ rows: [AXUIElement]) -> AXUIElement? {
      let hits = rows.filter { row in
        let n = norm(name(row))
        return n.contains(short) || n.contains(core)
      }
      guard !hits.isEmpty else { return nil }
      let withProvider = hits.filter { row in
        let n = norm(name(row))
        return !tight.isEmpty && (n.contains(tight) || n.contains(provider))
      }
      let pool = withProvider.isEmpty ? hits : withProvider
      return pool.min { norm(name($0)).count < norm(name($1)).count }
    }
    for _ in 0..<12 {
      wait(0.2)
      let rows = modelChoices()
      choice = names.lazy.compactMap { want in rows.first { norm(name($0)) == want } }.first
      if choice == nil { choice = loose(rows) }
      if choice != nil { break }
    }
    guard let choice else {
      // What the menu does offer, so a name the console cannot match is a fact, not a guess.
      let offered = Array(Set(modelChoices().map { name($0) }.filter { !$0.isEmpty })).sorted().prefix(6)
      let seen = offered.isEmpty ? "" : "（菜单里有：\(offered.joined(separator: " / "))）"
      throw Stop(code: "model_unavailable", message: "Codex 桌面版的模型菜单里没有 \(model)\(seen)")
    }
    press(choice)
    for _ in 0..<12 { wait(0.2); if !expanded(button) { break } }
    close(menu)
    for _ in 0..<8 { if shows(model: model) { break }; wait(0.2) }
    guard shows(model: model) else { throw Stop(code: "model_not_set", message: "在 Codex 桌面版里选了 \(model)，但它没有切换过去") }
    changed.append("model")
  }
  if let effort = wanted["effort"], !effort.isEmpty {
    guard let label = effortNames[effort] else { throw Stop(code: "effort_unavailable", message: "Codex 桌面版没有「\(effort)」这一档推理强度") }
    if !shows(effort: label) {
      // The slider's status names a level its own way ("Standard" for the button's "Medium").
      let step = effortSteps[label] ?? label
      guard open(menu), let power = powerRow() else { throw Stop(code: "no_effort_menu", message: "没能打开 Codex 桌面版的推理强度滑块") }
      // What the slider's status last said. It is a live region: the desktop says the slider's place
      // when the menu opens and after each step, and a moment later the line is empty again. It is
      // read as it comes (for up to a second), never once after a fixed pause.
      var said: String = ""
      func announcement() -> String { for _ in 0..<10 { let status = effortStatus(); if !status.isEmpty { return status }; wait(0.1) }; return "" }
      let opened = announcement()
      // "GPT-6.1 Sol Extended, 3 of 5.", "6.2 Astra 极高，第 4 项，共 6 项。": the level's name, then
      // its place. In another language the line reads otherwise, but its last two numbers are the
      // place and the count.
      // A slider names a level by the longest of the profile's words it ends with ("Extra High",
      // not the "High" inside it), and one model's slider may name the level by the button's own
      // word ("High") where another's names it "Extended": either is the level.
      let words = Set(effortNames.values).union(effortSteps.values)
      func named(_ full: String) -> String? { words.filter { full.hasSuffix(" " + $0) }.max { $0.count < $1.count } }
      func at(_ status: String) -> (name: String, index: Int, count: Int)? {
        trace("slider says \(status)")
        guard !status.isEmpty else { return nil }
        said = status
        if let match = status.range(of: #", (\d+) of (\d+)\.?$"#, options: .regularExpression) {
          let numbers = status[match].split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
          let level = String(status[..<match.lowerBound]).components(separatedBy: " ").last ?? ""
          if numbers.count == 2 { return (named(String(status[..<match.lowerBound])) ?? level, numbers[0], numbers[1]) }
        }
        let numbers = status.split(whereSeparator: { !($0.isASCII && $0.isNumber) }).compactMap { Int($0) }.suffix(2)
        guard numbers.count == 2, let low = numbers.min(), let high = numbers.max(), low >= 1 else { return nil }
        return ("", low, high)
      }
      func position() -> (name: String, index: Int, count: Int)? { at(announcement()) }
      // The slider row itself holds the keyboard focus once the menu opens, and it is left there:
      // set again over the accessibility tree, the focus goes to the button the menu hangs from,
      // and no arrow key reaches the slider. Only a row that is not focused is set, and checked.
      func hold() -> Bool {
        if focused(power) { return true }
        for _ in 0..<3 { focus(power); wait(0.2); if focused(power) { return true } }
        return false
      }
      // What was said when the menu opened, else what one step makes the desktop say.
      var start = at(opened) ?? position()
      if start == nil { _ = hold(); key(.left); wait(0.25); start = position() }
      if start == nil { key(.right); wait(0.25); start = position() }
      guard let start else { throw Stop(code: "no_effort_menu", message: "读不到 Codex 桌面版推理强度滑块的位置") }
      // A level is found by its place whenever the slider has as many places as the model has
      // levels, whatever language the desktop names them in; else by its name in the profile's
      // words. The levels are the ones the console sent (--efforts, lowest first), else the profile's.
      let listed = (wanted["efforts"] ?? "").split(separator: ",").map { String($0) }.filter { !$0.isEmpty }
      let order = listed.isEmpty ? effortOrder : listed
      let target = order.firstIndex(of: effort).map { $0 + 1 }
      let byPlace = target != nil && start.count == order.count
      func matches(_ now: (name: String, index: Int, count: Int)) -> Bool { byPlace ? now.index == target : now.name == step || now.name == label }
      // One arrow key and what the slider then says. A key that landed elsewhere brings no new
      // announcement (the last one is cleared a moment after it was made), so the row is held on
      // to and the key is pressed again, twice at most.
      func nudge(_ code: Key) -> (name: String, index: Int, count: Int)? {
        for _ in 0..<3 { _ = hold(); key(code); wait(0.25); if let now = position() { return now } }
        return nil
      }
      var last = start
      let was = start.index
      var found = matches(start)
      if byPlace {
        // Straight to the level's place, one step at a time, each step confirmed by what it says.
        var stalled = 0
        for _ in 0..<start.count where !found {
          guard let now = nudge(last.index < (target ?? last.index) ? .right : .left) else { break }
          stalled = now.index == last.index ? stalled + 1 : 0
          last = now; found = matches(now)
          if stalled >= 2 { break }
        }
      } else {
        // Down to the first level, then up one at a time until the status names the one wanted.
        for _ in 0..<start.index where !found { if let now = nudge(.left) { last = now; found = matches(now) } }
        for _ in 0..<start.count where !found { if let now = nudge(.right) { last = now; found = matches(now) } }
      }
      guard found else { throw Stop(code: "effort_not_moved", message: "没能在 Codex 桌面版里把推理强度调到「\(label)」：方向键没有移动它的滑块") }
      let moved = last.index != was
      close(menu)
      // The closed button names the level too, in the profile's words, or in the desktop's own
      // where those are the ones the status used ("<model> <level>", both). Elsewhere the status
      // and the button may name one level differently ("深度" and "高"), so where the button speaks
      // none of the profile's words the menu is opened once more, and says where the slider was left.
      func worded() -> Bool { effortNames.values.contains { shows(effort: $0) } }
      func agrees() -> Bool { !said.isEmpty && !shownLabel().isEmpty && said.hasPrefix(shownLabel()) }
      for _ in 0..<8 { if shows(effort: label) || agrees() { break }; wait(0.2) }
      var settled = shows(effort: label) || agrees()
      if !settled, !worded(), open(menu) {
        defer { close(menu) }
        settled = at(announcement()).map(matches) ?? false
      }
      guard found, settled else { throw Stop(code: "effort_not_set", message: "Codex 桌面版里这个模型没有「\(label)」这一档推理强度") }
      if moved { changed.append("effort") }
    }
  }
  return changed
}

// ---- the New chat page ----
func onNewPage() -> Bool { current().isEmpty && projectMenu() != nil && find("composer") != nil }
func openNewPage() -> Bool {
  if onNewPage() { return true }
  guard let new = find("newChat") else { return false }
  press(new)
  return until(6) { onNewPage() }
}
// The project's button is named "Change project: <name>": the project is what follows the
// profile's "projectPrefix", or, named another way (another language), what follows its colon.
func shownProject() -> String {
  guard let own = find("projectMenu").map(name) else { return "" }
  let prefix = setting("projectPrefix")
  return !prefix.isEmpty && own.hasPrefix(prefix) ? String(own.dropFirst(prefix.count)) : labelled(own)?.value ?? ""
}
// The project menu is a search box over a list of the desktop's projects, by name.
func pickProject(_ project: String) throws {
  if project == ":none" {
    func projectless() -> Bool { find("projectChooser") != nil && find("noProject") == nil }
    if projectless() { return }
    if let clear = find("noProject") {
      press(clear)
      if until(1.5, projectless) { return }
    }
    // The inline clear button can be hidden until hovered. The picker exposes the same action.
    if open(projectMenu, opened: { find("projectList") != nil }) {
      let clear = find("noProject")
      let choices = findAll("projectlessOption").filter { choice in clear.map { !CFEqual($0, choice) } ?? true }
      if choices.count == 1 {
        press(choices[0])
        if until(2.4, projectless) { return }
      }
      close(projectMenu)
    }
    throw Stop(code: "project_not_set", message: "在 Codex 桌面版里选了不在项目里，但项目没有切换过去")
  }
  if shownProject() == project { return }
  guard open(projectMenu, opened: { find("projectList") != nil }) else { throw Stop(code: "no_project_menu", message: "没能打开 Codex 桌面版的项目菜单") }
  func children(_ e: AXUIElement) -> [AXUIElement] { attr(e, "AXChildren") as? [AXUIElement] ?? [] }
  // A row is named by the first text inside it: a project in a folder of another name is its name
  // followed by the folder's ("agent-desktop unified-desktop-web" as the row's own text).
  func text(_ row: AXUIElement) -> String { within(row) { role($0) == "AXStaticText" && !CFEqual($0, row) }.map(value).first { !$0.isEmpty } ?? (value(row).isEmpty ? label(row) : value(row)) }
  // The rows are the list's children, and those of a box the page puts some of them in (measured
  // on 26.1117: the projects are in one group, for the fade at its edge, with "New project" after it).
  func option() -> AXUIElement? {
    let marked = findAll("projectRow")
    let rows = marked.isEmpty ? (find("projectList").map(children) ?? []).flatMap { role($0) == "AXGroup" ? children($0) : [$0] } : marked
    let options = rows.filter { text($0) == project }
    return options.count == 1 ? options.first : nil
  }
  guard let row = option() else { close(projectMenu); throw Stop(code: "project_unavailable", message: "Codex 桌面版的项目菜单里没有「\(project)」") }
  // Accessibility can see the entire list even when a project row is below the viewport.
  act(row, "AXScrollToVisible")
  anchor = row
  wait(0.3)
  guard let visible = option() else { close(projectMenu); throw Stop(code: "project_unavailable", message: "Codex 桌面版的项目菜单里没有「\(project)」") }
  press(visible)
  anchor = nil
  guard until(4, { shownProject() == project }) else { close(projectMenu); throw Stop(code: "project_not_set", message: "在 Codex 桌面版里选了「\(project)」，但项目没有切换过去") }
}

let previous = startedOn()
func back() { if !previous.isEmpty { _ = show(previous) } }
// The New chat page is read with `--stay` while the console shows a new chat (new-shown); the
// shared driver's new-leave takes the desktop back afterwards, unless somebody is writing there.
// (An empty message box here reads as its placeholder, "Do anything": what says somebody is
// writing is the Send button, which the page shows only once the box holds text.)
// (Where Send is not found by its name, the box itself says it: it holds something that is not its placeholder.)
leaveNewPage(inUse: { onNewPage() && (find("send") != nil || find("composer").map(holdsText) == true) })

// The app's ChatGPT mode has its own New chat page, without projects or models: the shared driver
// puts the desktop in Codex mode first (profile "spaces") and back afterwards.

switch args.first {
case "new":
  let text = stdinText()
  guard !text.isEmpty else { fail("usage", "消息是空的") }
  let project = args.count > 1 ? args[1] : "-"
  func giveUp(_ code: String, _ message: String) -> Never { clear("composer"); back(); fail(code, message) }
  guard openNewPage() else { back(); fail("no_new_page", "没能在 Codex 桌面版里打开新建聊天页") }
  var changed: [String] = []
  do {
    if project != "-" { try pickProject(project); changed.append("project") }
    changed += try applySettings()
  } catch let stop as Stop { giveUp(stop.code, stop.message) } catch { giveUp("failed", "\(error)") }
  guard fill("composer", text, ready: "send"), onNewPage() else { giveUp("fill_failed", "没能把消息填进 Codex 桌面版的输入框") }
  guard let send = sendButton("send") else { giveUp("no_send", "Codex 桌面版没有出现发送按钮") }
  press(send)
  // Not pressed (the driver's `sole`: several controls answered to it): nothing was sent.
  if heldBack() { giveUp("no_send", "Codex 桌面版没有出现发送按钮") }
  // The page becomes the new chat once the desktop has started it.
  var started = false
  for _ in 0..<40 { wait(); if !onNewPage() || !current().isEmpty { started = true; break } }
  let title = current()
  back()
  out(["ok": true, "started": started, "title": title, "restored": previous, "changed": changed])
case "new-shown":
  guard openNewPage() else { back(); fail("no_new_page", "没能在 Codex 桌面版里打开新建聊天页") }
  for _ in 0..<10 { if modelMenu() != nil { break }; wait(0.2) }
  let shown = shownLabel()
  // Left on the page when asked to stay (`--stay`): the answer names the conversation to go back to.
  if !staying || shown.isEmpty { back() }
  guard !shown.isEmpty else { fail("no_model_menu", "Codex 桌面版的新建页上没有模型菜单") }
  out(["ok": true, "shown": ["model": shown], "restored": previous, "previous": previous, "stayed": staying])
case "settings":
  let title = args.count > 1 ? args[1] : ""
  guard !title.isEmpty else { fail("usage", "缺少会话标题") }
  guard show(title) else { back(); fail("not_found", "没能在 Codex 桌面版的侧栏里找到这个聊天") }
  do {
    let changed = try applySettings()
    let shown = shownLabel()
    if previous != title { back() }
    out(["ok": true, "changed": changed, "shown": shown])
  } catch let stop as Stop { if previous != title { back() }; fail(stop.code, stop.message) } catch { back(); fail("failed", "\(error)") }
case "stop", "resume":
  let title = args.count > 1 ? args[1] : ""
  guard !title.isEmpty else { fail("usage", "缺少会话标题") }
  func leave() { if previous != title { back() } }
  guard show(title) else { back(); fail("not_found", "没能在 Codex 桌面版的侧栏里找到这个聊天") }
  // The composer's main button is Stop while a turn runs, Resume while the chat's queue is held
  // after a stopped turn, the voice button otherwise, and Send once the box holds text: same
  // place, same classes, so only its name tells which.
  func slot() -> AXUIElement? { find(setting("sendSlot")) }
  // Pressed, and done once that place shows another button.
  func pressed(_ button: AXUIElement) -> Bool {
    let was = name(button)
    guard act(button, kAXPressAction as String) == .success, !heldBack() else { return false }
    for _ in 0..<16 { wait(); if current() != title { return false }; if let now = slot(), name(now) != was { return true } }
    return false
  }
  if args.first == "resume" {
    // (The page of a chat just brought up draws its queue a moment after its title.)
    var resume: AXUIElement?
    for _ in 0..<12 { resume = find("resume"); if resume != nil || find("stop") != nil { break }; wait() }
    // Running already: the desktop took the queue up by itself.
    if resume == nil, find("stop") != nil { leave(); out(["ok": true, "running": true, "restored": previous]) }
    guard let resume else { leave(); fail("not_paused", "Codex 桌面版里这个聊天没有显示可以继续的排队消息") }
    let went = pressed(resume)
    leave()
    went ? out(["ok": true, "restored": previous]) : fail("not_resumed", "按了继续，但 Codex 桌面版没有开始处理排队的消息")
  }
  // Stop by its name; on a desktop shown in another language (neither Send nor Stop is there by
  // the profile's words), the button in that place while the box is empty. The caller asks only
  // while the record says the turn is running.
  func stopButton() -> AXUIElement? {
    if let named = find("stop") { return named }
    guard !spoken("send"), !spoken("stop"), !spoken("resume"), let box = find("composer"), !holdsText(box) else { return nil }
    return slot()
  }
  var stop: AXUIElement?
  for _ in 0..<8 { stop = stopButton(); if stop != nil || find("send") != nil { break }; wait() }
  guard let stop else {
    leave()
    if find("send") != nil { fail("draft", "这个聊天的输入框里有还没发出的内容，Codex 桌面版这时把停止按钮换成了发送") }
    fail("not_running", "这个聊天在 Codex 桌面版里没有在运行")
  }
  let went = pressed(stop)
  leave()
  went ? out(["ok": true, "restored": previous]) : fail("not_stopped", "按了停止，但 Codex 桌面版还在运行")
default:
  fail("usage", "未知命令")
}
