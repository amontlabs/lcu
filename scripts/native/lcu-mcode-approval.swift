// One process per original Computer Use request. No saved decisions or automation privileges.
import AppKit

func cancel() -> Never { exit(1) }

let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 3, ["once", "session"].contains(args[1]),
      let session = CGSessionCopyCurrentDictionary() as? [String: Any],
      session["kCGSSessionOnConsoleKey"] as? Bool == true,
      session["CGSSessionScreenIsLocked"] as? Bool != true else { cancel() }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let alert = NSAlert()
let id = args[0]
let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") == true
let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)
let name: String
if let url, let bundle = Bundle(url: url), bundle.bundleIdentifier == id {
    // A command-line helper has no app localization, so use the user's languages explicitly.
    let language = Bundle.preferredLocalizations(from: bundle.localizations, forPreferences: Locale.preferredLanguages).first
    let strings = language.flatMap { bundle.url(forResource: "InfoPlist", withExtension: "strings", subdirectory: nil, localization: $0) }
    let info = strings.flatMap { try? Data(contentsOf: $0) }.flatMap {
        try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any]
    }
    name = info?["CFBundleDisplayName"] as? String ?? info?["CFBundleName"] as? String
        ?? FileManager.default.displayName(atPath: url.path)
    alert.icon = NSWorkspace.shared.icon(forFile: url.path)
} else {
    name = id
}
guard !name.isEmpty, name.count <= 100,
      name.rangeOfCharacter(from: .controlCharacters) == nil else { cancel() }
alert.messageText = chinese ? "MiniMax Code 请求操作「\(name)」" : "Allow MiniMax Code to control “\(name)”?"
alert.informativeText = chinese
    ? "允许后，AI 可以查看\(name)窗口中的内容、点击按钮和输入文字。"
    : "The AI will be able to read window contents, click buttons and type in this app."
if !args[2].isEmpty { alert.informativeText += "\n\n" + args[2] }

var choices = ["decline", "once"]
alert.addButton(withTitle: chinese ? "拒绝" : "Decline")
alert.addButton(withTitle: chinese ? "仅允许一次" : "Allow once")
if args[1] == "session" {
    choices.append("session")
    alert.addButton(withTitle: chinese ? "本次对话允许" : "Allow this conversation")
}

let window = alert.window
window.center()
alert.layout()
// AppKit can change the default as it enters the modal loop. Return must never consent.
@MainActor func setDefault() {
    for (index, button) in alert.buttons.enumerated() {
        button.keyEquivalent = index == 0 ? "\r" : ""
    }
    window.defaultButtonCell = alert.buttons[0].cell as? NSButtonCell
}
MainActor.assumeIsolated { setDefault() }
RunLoop.main.perform(inModes: [.modalPanel]) { MainActor.assumeIsolated { setDefault() } }
let monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
    if event.keyCode == 36 || event.keyCode == 76 {
        alert.buttons[0].performClick(nil)
        return nil
    }
    if event.keyCode == 53 || (event.modifierFlags.contains(.command) && event.charactersIgnoringModifiers == "w") {
        app.abortModal()
        return nil
    }
    return event
}
let timer = Timer(timeInterval: 110, repeats: false) { _ in app.abortModal() }
RunLoop.main.add(timer, forMode: .modalPanel)
app.activate(ignoringOtherApps: true)
let result = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
guard choices.indices.contains(result) else { cancel() }
print(choices[result])
