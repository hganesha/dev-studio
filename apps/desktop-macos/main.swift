import AppKit
import Foundation

final class Launcher: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var window: NSWindow!
    let status = NSTextField(wrappingLabelWithString: "Choose where to open Studio.")
    var backend: MacBackend!
    var localProcess: Process?
    var localOrigin: URL?
    var instanceID: String?
    var pending = false, quitting = false
    var terminationSignal: DispatchSourceSignal?
    let args = Array(CommandLine.arguments.dropFirst())
    var queuedRepository: URL?

    func argument(_ name: String) -> String? {
        guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let profile = argument("--profile").map { URL(fileURLWithPath: $0) } ?? base.appendingPathComponent("Dev Studio/Profile")
        let menu = NSMenu(), item = NSMenuItem(), appMenu = NSMenu()
        menu.addItem(item); item.submenu = appMenu
        appMenu.addItem(withTitle: "Quit Dev Studio", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 470, height: 235),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Dev Studio"; window.isReleasedWhenClosed = false; window.delegate = self
        let views = NSStackView()
        views.orientation = .vertical; views.alignment = .leading; views.spacing = 12
        let title = NSTextField(labelWithString: "Dev Studio")
        title.font = NSFont.boldSystemFont(ofSize: 22)
        views.addArrangedSubview(title)
        views.addArrangedSubview(row([("Run on this Mac", #selector(openLocal)), ("Connect to a team Studio…", #selector(team))]))
        views.addArrangedSubview(row([("Add repository…", #selector(selectRepo)), ("CLI folder…", #selector(tools)),
                                      ("Open log", #selector(showLog))]))
        views.addArrangedSubview(status)
        views.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(views)
        NSLayoutConstraint.activate([views.leadingAnchor.constraint(equalTo: window.contentView!.leadingAnchor, constant: 20),
                                     views.trailingAnchor.constraint(equalTo: window.contentView!.trailingAnchor, constant: -20),
                                     views.topAnchor.constraint(equalTo: window.contentView!.topAnchor, constant: 20)])
        window.center(); window.makeKeyAndOrderFront(nil)
        do { backend = try MacBackend(profile: profile) } catch { status.stringValue = error.localizedDescription; return }
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(woke),
            name: NSWorkspace.didWakeNotification, object: nil)
        signal(SIGTERM, SIG_IGN)
        terminationSignal = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        terminationSignal?.setEventHandler { NSApp.terminate(nil) }
        terminationSignal?.resume()
        if let path = argument("--repository") { queuedRepository = URL(fileURLWithPath: path) }
        if args.contains("--local") || queuedRepository != nil { openLocal() }
    }

    func row(_ buttons: [(String, Selector)]) -> NSStackView {
        NSStackView(views: buttons.map { NSButton(title: $0.0, target: self, action: $0.1) })
    }
    var toolFolder: String? { UserDefaults.standard.string(forKey: "ToolFolder") }
    @objc func showLog() {
        guard let backend else { return }
        NSWorkspace.shared.activateFileViewerSelecting([backend.log])
    }

    func chooseFolder(_ prompt: String) -> URL? {
        let panel = NSOpenPanel()
        panel.prompt = prompt; panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        return panel.runModal() == .OK ? panel.url : nil
    }
    @objc func tools() {
        guard let url = chooseFolder("Use CLI folder") else { return }
        UserDefaults.standard.set(url.resolvingSymlinksInPath().path, forKey: "ToolFolder")
        status.stringValue = "CLI folder saved. Quit and reopen Studio to use it."
    }

    @objc func openLocal() {
        guard let backend, !pending else { return }
        if let origin = localOrigin { checkLocal(origin, reopen: true); return }
        pending = true
        status.stringValue = "Starting local Studio…"
        do {
            localProcess = try backend.launch("local", [], toolFolder: toolFolder, ready: { result in
                self.pending = false
                do {
                    let r = try result.get()
                    guard r["mode"] as? String == "local", let origin = r["origin"] as? String, let url = URL(string: origin),
                          url.scheme == "http", ["127.0.0.1", "localhost", "[::1]"].contains(url.host),
                          let ready = r["ready"] as? [String: Any], ready["version"] as? Int == 1,
                          let id = ready["instanceId"] as? String else { throw LauncherError("Unexpected controller response.") }
                    if r["ownership"] as? String != "started" { self.localProcess = nil }
                    self.localOrigin = url; self.instanceID = id
                    self.status.stringValue = "Local Studio is ready at \(origin)."
                    if let repo = self.queuedRepository { self.queuedRepository = nil; self.register(repo) }
                    if !self.quitting { self.open(url) }
                } catch { self.status.stringValue = error.localizedDescription }
            }, exited: { process in
                if self.localProcess === process {
                    self.localProcess = nil; self.localOrigin = nil; self.instanceID = nil
                    if !self.pending { self.status.stringValue = "Local Studio has stopped." }
                    if self.quitting { NSApp.terminate(nil) }
                }
            })
        } catch { pending = false; status.stringValue = error.localizedDescription }
    }

    @objc func woke() {
        if let origin = localOrigin { checkLocal(origin, reopen: false) }
    }
    func checkLocal(_ origin: URL, reopen: Bool) {
        let id = instanceID
        var request = URLRequest(url: origin.appendingPathComponent("api/startup"))
        request.timeoutInterval = 5; request.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: request) { data, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode
            let info = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            DispatchQueue.main.async {
                guard self.localOrigin == origin && self.instanceID == id else { return }
                if (status == 200 && info?["instanceId"] as? String == id) || (status == 401 && self.localProcess?.isRunning == true) {
                    self.status.stringValue = "Local Studio is ready at \(origin.absoluteString)."
                    if reopen { self.open(origin) }
                } else if self.localProcess?.isRunning == true {
                    self.status.stringValue = "Local Studio is reconnecting. Try again in a moment."
                } else {
                    self.localOrigin = nil; self.instanceID = nil
                    self.status.stringValue = "Local Studio disconnected. Run on this Mac to reconnect."
                    if reopen { self.openLocal() }
                }
            }
        }.resume()
    }

    func open(_ url: URL) { if !args.contains("--no-browser") { NSWorkspace.shared.open(url) } }

    @objc func team() {
        guard let backend else { return }
        let dialog = NSAlert()
        dialog.messageText = "Team Studio URL"
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 24))
        field.stringValue = UserDefaults.standard.string(forKey: "TeamOrigin") ?? ""
        field.placeholderString = "https://studio.example.com"
        dialog.accessoryView = field; dialog.addButton(withTitle: "Connect"); dialog.addButton(withTitle: "Cancel")
        dialog.window.initialFirstResponder = field
        guard dialog.runModal() == .alertFirstButtonReturn else { return }
        do {
            _ = try backend.launch("hosted", [field.stringValue], toolFolder: toolFolder, ready: { result in
                do {
                    let receipt = try result.get()
                    guard let origin = receipt["origin"] as? String, let url = URL(string: origin) else { throw LauncherError("Invalid Studio URL.") }
                    UserDefaults.standard.set(origin, forKey: "TeamOrigin"); self.open(url)
                } catch { self.status.stringValue = error.localizedDescription }
            }, exited: { _ in })
        } catch { status.stringValue = error.localizedDescription }
    }

    @objc func selectRepo() {
        if let chosen = chooseFolder("Add repository") { register(chosen) }
    }
    func register(_ url: URL) {
        guard let origin = localOrigin, let id = instanceID else { queuedRepository = url; openLocal(); return }
        do {
            _ = try backend.launch("register", [origin.absoluteString, id, url.path], toolFolder: toolFolder, ready: { result in
                do {
                    let info = try result.get()
                    self.status.stringValue = "Added \(info["name"] as? String ?? url.lastPathComponent) to local Studio."
                } catch { self.status.stringValue = error.localizedDescription }
            }, exited: { _ in })
        } catch { status.stringValue = error.localizedDescription }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window?.makeKeyAndOrderFront(nil)
        if let origin = localOrigin { checkLocal(origin, reopen: true) }
        return true
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let child = localProcess, child.isRunning else { return .terminateNow }
        if !quitting {
            quitting = true; child.terminate()
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                if child.isRunning {
                    self.quitting = false
                    self.status.stringValue = "Studio is still running. Finish or cancel active work before quitting."
                }
            }
        }
        return .terminateCancel
    }
}
let app = NSApplication.shared
let delegate = Launcher()
app.delegate = delegate; app.setActivationPolicy(.regular)
app.run()
