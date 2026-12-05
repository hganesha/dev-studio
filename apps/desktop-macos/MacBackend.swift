import Foundation
import Security

struct LauncherError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

enum ProfileKey {
    static let service = "com.devstudio.desktop.profile-key"

    static func load(_ profile: URL) throws -> Data {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: profile.path,
        ]
        var lookup = query
        lookup[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecSuccess, let key = result as? Data, key.count == 32 { return key }
        guard status == errSecItemNotFound else { throw LauncherError("Cannot read the profile key from Keychain (\(status)).") }
        if FileManager.default.fileExists(atPath: profile.appendingPathComponent("secrets.json").path) {
            throw LauncherError("Restore the Keychain item for this profile before opening its saved secrets.")
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw LauncherError("Cannot create a profile key.") }
        let key = Data(bytes)
        var record = query
        record[kSecValueData as String] = key
        record[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let written = SecItemAdd(record as CFDictionary, nil)
        if written == errSecDuplicateItem { return try load(profile) }
        guard written == errSecSuccess else { throw LauncherError("Cannot save the profile key in Keychain (\(written)).") }
        return key
    }
}

struct MacBackend {
    let resources: URL
    let node: URL
    let profile: URL
    let log: URL

    init(profile: URL) throws {
        let fm = FileManager.default
        guard let bundle = Bundle.main.resourceURL else { throw LauncherError("Open Dev Studio from the app bundle.") }
        resources = bundle.appendingPathComponent("studio")
        node = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node")
        try fm.createDirectory(at: profile, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        self.profile = profile.standardizedFileURL.resolvingSymlinksInPath()
        log = self.profile.appendingPathComponent("launcher.log")
    }

    func launch(_ op: String, _ args: [String], toolFolder: String?,
                ready: @escaping (Result<[String: Any], Error>) -> Void,
                exited: @escaping (Process) -> Void) throws -> Process {
        let fm = FileManager.default
        let child = Process()
        child.executableURL = node
        child.currentDirectoryURL = resources
        child.arguments = ["--import", "tsx", "apps/desktop-macos/backend.ts", op, profile.path] + args
        var env = ProcessInfo.processInfo.environment
        let home = fm.homeDirectoryForCurrentUser.path
        let bins = [toolFolder, home + "/.local/bin", home + "/.volta/bin", home + "/.bun/bin",
                    home + "/Library/pnpm", home + "/.opencode/bin", "/opt/homebrew/bin", "/usr/local/bin",
                    "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
                    "/Applications/Docker.app/Contents/Resources/bin"].compactMap { $0 }
        var seen = Set<String>()
        let system = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        let inherited = (env["PATH"] ?? "").components(separatedBy: ":")
        env["PATH"] = ([node.deletingLastPathComponent().path] + bins + system + inherited)
            .filter { $0.hasPrefix("/") && !$0.contains(":") && seen.insert($0).inserted }.joined(separator: ":")
        for key in ["NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV"] { env.removeValue(forKey: key) }
        env["DEVSTUDIO_FOLDER_ROOT"] = home
        env["DEVSTUDIO_DATA"] = profile.path
        child.environment = env
        let input = Pipe(), output = Pipe()
        child.standardInput = input
        child.standardOutput = output
        // Each process opens the log with append semantics, including concurrent registration calls.
        let fd = Darwin.open(log.path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw LauncherError("Cannot open the profile log.") }
        let diagnostics = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        child.standardError = diagnostics
        child.terminationHandler = { process in DispatchQueue.main.async { exited(process) } }
        let key = op == "local" ? try ProfileKey.load(profile) : nil
        try child.run()
        try output.fileHandleForWriting.close()
        try input.fileHandleForReading.close()
        // Environment, arguments, receipts and files never carry the wrapping key.
        if let key { try input.fileHandleForWriting.write(contentsOf: key) }
        try input.fileHandleForWriting.close()

        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result<[String: Any], Error> {
                var bytes = Data()
                while bytes.count < 65536 {
                    let part = output.fileHandleForReading.availableData
                    if part.isEmpty { break }
                    bytes.append(part)
                    if bytes.contains(10) { break }
                }
                guard let line = bytes.split(separator: 10).first,
                      let object = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else {
                    throw LauncherError("Studio could not complete \(op). Open the launcher log for details.")
                }
                return object
            }
            DispatchQueue.main.async { ready(result) }
        }
        return child
    }
}
