import CryptoKit
import Foundation
import LauncherUI
import Security

/// The keychain's default ACL trusts only the creating app, so other programs
/// get a prompt for the signing key.
final class TreeSigner {
    static let notesRef = "stella-signed"
    static let keychainService = "sh.stella.launcher.tree-signing"
    static let keychainAccount = "p256"
    static let keychainSeedAccount = "mldsa44-seed"

    private let key: P256.Signing.PrivateKey
    private let seed: Data?
    let root: URL

    init(paths: LauncherPaths) throws {
        root = paths.root
        if let file = ProcessInfo.processInfo.environment["STELLA_LAUNCHER_KEY_FILE"]?
            .trimmingCharacters(in: .whitespacesAndNewlines), !file.isEmpty {
            let url = URL(fileURLWithPath: (file as NSString).expandingTildeInPath)
            key = try TreeSigner.loadOrCreateFileKey(url)
            seed = TreeSigner.loadOrCreateFileSeed(URL(fileURLWithPath: url.path + ".mldsa44"))
        } else {
            key = try TreeSigner.loadOrCreateKeychainKey()
            seed = TreeSigner.loadOrCreateKeychainSeed()
        }
        let pem = key.publicKey.pemRepresentation + "\n"
        if (try? String(contentsOf: paths.signingPub, encoding: .utf8)) != pem {
            try pem.write(to: paths.signingPub, atomically: true, encoding: .utf8)
        }
    }

    var publicKeySPKIBase64: String { key.publicKey.derRepresentation.base64EncodedString() }

    static func message(tree: String) -> Data { Data("stella-tree-v1\n\(tree)\n".utf8) }

    /// The install's hybrid tree key (p256+mldsa44): this P-256 key and its ML-DSA-44 seed.
    func treeKey() -> (p256Public: Data, seed: Data)? {
        guard let seed else { return nil }
        return (key.publicKey.x963Representation, seed)
    }

    func p256Sign(_ message: Data) -> Data? { try? key.signature(for: message).rawRepresentation }

    func p256Verify(_ message: Data, _ signature: Data) -> Bool {
        guard let parsed = try? P256.Signing.ECDSASignature(rawRepresentation: signature) else { return false }
        return key.publicKey.isValidSignature(parsed, for: message)
    }

    func treePublicKey(git: GitTool) -> String? {
        guard let made = SharedHost(git: git, signer: self, app: root).call({ sk_tree_public_key($0) }) else { return nil }
        defer { free(made) }
        return String(cString: made)
    }

    func treeRatcheted(git: GitTool) -> Bool {
        SharedHost(git: git, signer: self, app: root).call { sk_tree_ratcheted($0) } == 1
    }

    /// Classical-only notes stop counting here once every signed version has a hybrid note too.
    func ratchet(git: GitTool, app: URL) {
        if SharedHost(git: git, signer: self, app: app).call({ sk_tree_ratchet($0) }) != 1 {
            log("signing: classical notes still count here")
        }
    }

    func signature(tree: String) throws -> String {
        try key.signature(for: TreeSigner.message(tree: tree)).derRepresentation.base64EncodedString()
    }

    func verify(tree: String, note: String) -> Bool {
        guard let der = Data(base64Encoded: note.trimmingCharacters(in: .whitespacesAndNewlines)),
              let signature = try? P256.Signing.ECDSASignature(derRepresentation: der)
        else { return false }
        return key.publicKey.isValidSignature(signature, for: TreeSigner.message(tree: tree))
    }

    @discardableResult
    func signHead(git: GitTool, app: URL, expected: String?) throws -> String {
        let host = SharedHost(git: git, signer: self, app: app)
        return try host.take(host.call { sk_sign_head($0, expected) })
    }

    func outsideChanges(git: GitTool, app: URL) throws -> OutsideChanges? {
        let head = try git.run(["rev-parse", "HEAD"], cwd: app)
        let headTree = try git.run(["rev-parse", "HEAD^{tree}"], cwd: app)
        let clean = try changedFiles(git: git, app: app).isEmpty
        let headSigned = isSigned(git: git, app: app, commit: head, tree: headTree)
        if clean && headSigned { return nil }
        let tree = clean ? headTree : try workingTree(git: git, app: app)
        let base = headSigned ? head : try newestSignedAncestor(git: git, app: app, head: head)
        var files: [OutsideChanges.File] = []
        if let base {
            let diff = try git.raw(["diff-tree", "-r", "--no-renames", "--name-status", "-z", base, tree], cwd: app)
            guard diff.code == 0 else { throw LauncherError("git diff-tree failed: \(diff.stderr)") }
            let fields = diff.stdout.split(separator: "\0", omittingEmptySubsequences: true).map(String.init)
            var index = 0
            while index + 1 < fields.count {
                files.append(OutsideChanges.File(status: fields[index], path: fields[index + 1]))
                index += 2
            }
        }
        return OutsideChanges(head: head, tree: tree, files: files)
    }

    func acceptOutsideChanges(_ seen: OutsideChanges, git: GitTool, app: URL) throws -> Bool {
        guard let now = try outsideChanges(git: git, app: app) else { return true }
        guard now.head == seen.head, now.tree == seen.tree else {
            log("outside: the checkout changed while the notice was up; asking again")
            return false
        }
        var head = seen.head
        let headTree = try git.run(["rev-parse", "HEAD^{tree}"], cwd: app)
        if seen.tree != headTree {
            let commit = try git.run(
                ["commit-tree", seen.tree, "-p", head, "-m", "Changes made outside Stella"],
                cwd: app, extraEnv: GitTool.identityEnv)
            try git.run(["update-ref", "-m", "stella: accept changes made outside Stella", "HEAD", commit, head], cwd: app)
            try git.run(["reset", "-q"], cwd: app)
            head = commit
        }
        try signHead(git: git, app: app, expected: head)
        log("outside: accepted \(seen.files.count) file(s) as \(head.prefix(12))")
        return true
    }

    func isSigned(git: GitTool, app: URL, commit: String, tree: String) -> Bool {
        SharedHost(git: git, signer: self, app: app).call { sk_commit_signed($0, commit, tree) } == 1
    }

    private func newestSignedAncestor(git: GitTool, app: URL, head: String) throws -> String? {
        let listed = try git.raw(["notes", "--ref", TreeSigner.notesRef, "list"], cwd: app)
        let annotated = Set(listed.stdout.split(separator: "\n").compactMap { $0.split(separator: " ").last.map(String.init) })
        guard !annotated.isEmpty else { return nil }
        let history = try git.run(["rev-list", "--max-count=500", head], cwd: app).split(separator: "\n").map(String.init)
        for commit in history where annotated.contains(commit) {
            let tree = try git.run(["rev-parse", "\(commit)^{tree}"], cwd: app)
            if isSigned(git: git, app: app, commit: commit, tree: tree) { return commit }
        }
        return nil
    }

    private func workingTree(git: GitTool, app: URL) throws -> String {
        let fm = FileManager.default
        let index = URL(fileURLWithPath: try git.run(["rev-parse", "--git-path", "index"], cwd: app), relativeTo: app)
            .standardizedFileURL
        let scratch = index.deletingLastPathComponent().appendingPathComponent("stella-outside-\(getpid()).index")
        try? fm.removeItem(at: scratch)
        defer { try? fm.removeItem(at: scratch) }
        if fm.fileExists(atPath: index.path) { try fm.copyItem(at: index, to: scratch) }
        let env = ["GIT_INDEX_FILE": scratch.path]
        try git.run(["add", "-A"], cwd: app, extraEnv: env)
        return try git.run(["write-tree"], cwd: app, extraEnv: env)
    }

    func changedFiles(git: GitTool, app: URL) throws -> [String] {
        try git.run(["status", "--porcelain=v1", "--untracked-files=all"], cwd: app)
            .split(separator: "\n").map { String($0) }.filter { !$0.isEmpty }
    }

    private static func loadOrCreateFileKey(_ url: URL) throws -> P256.Signing.PrivateKey {
        if FileManager.default.fileExists(atPath: url.path) {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            if let mode = attributes[.posixPermissions] as? NSNumber, mode.intValue & 0o077 != 0 {
                throw LauncherError("\(url.path) must not be readable by other users (chmod 600).")
            }
            let pem = try String(contentsOf: url, encoding: .utf8)
            return try P256.Signing.PrivateKey(pemRepresentation: pem)
        }
        let key = P256.Signing.PrivateKey()
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard FileManager.default.createFile(
            atPath: url.path, contents: Data((key.pemRepresentation + "\n").utf8),
            attributes: [.posixPermissions: 0o600])
        else { throw LauncherError("Could not write \(url.path).") }
        log("signing: generated a key file at \(url.path)")
        return key
    }

    /// The ML-DSA-44 half is kept where the P-256 key is; without it this install signs classically only.
    private static func loadOrCreateFileSeed(_ url: URL) -> Data? {
        let fm = FileManager.default
        if fm.fileExists(atPath: url.path) {
            if let mode = (try? fm.attributesOfItem(atPath: url.path))?[.posixPermissions] as? NSNumber, mode.intValue & 0o077 != 0 {
                log("signing: \(url.path) must not be readable by other users (chmod 600)")
                return nil
            }
            guard let text = try? String(contentsOf: url, encoding: .utf8),
                  let seed = Data(base64Encoded: text.trimmingCharacters(in: .whitespacesAndNewlines)), seed.count == 32
            else {
                log("signing: \(url.path) is not an ML-DSA-44 seed")
                return nil
            }
            return seed
        }
        guard let seed = freshSeed(),
              fm.createFile(atPath: url.path, contents: Data((seed.base64EncodedString() + "\n").utf8),
                            attributes: [.posixPermissions: 0o600])
        else {
            log("signing: could not write \(url.path); signing with the classical key only")
            return nil
        }
        log("signing: generated a post-quantum key file at \(url.path)")
        return seed
    }

    private static func loadOrCreateKeychainSeed() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainSeedAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, data.count == 32 { return data }
        guard status == errSecItemNotFound, let seed = freshSeed() else {
            log("signing: the post-quantum key isn't readable from the keychain (\(status)); signing with the classical key only")
            return nil
        }
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainSeedAccount,
            kSecAttrLabel as String: "Stella app signing key (post-quantum)",
            kSecValueData as String: seed,
        ]
        let added = SecItemAdd(add as CFDictionary, nil)
        guard added == errSecSuccess else {
            log("signing: could not store the post-quantum key in the keychain (\(added)); signing with the classical key only")
            return nil
        }
        log("signing: generated a post-quantum keychain key")
        return seed
    }

    private static func freshSeed() -> Data? {
        var bytes = [UInt8](repeating: 0, count: 32)
        return SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess ? Data(bytes) : nil
    }

    private static func loadOrCreateKeychainKey() throws -> P256.Signing.PrivateKey {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data {
            return try P256.Signing.PrivateKey(rawRepresentation: data)
        }
        guard status == errSecItemNotFound else {
            throw LauncherError("Could not read the signing key from the keychain (\(status)).")
        }
        let key = P256.Signing.PrivateKey()
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrLabel as String: "Stella app signing key",
            kSecValueData as String: key.rawRepresentation,
        ]
        let added = SecItemAdd(add as CFDictionary, nil)
        guard added == errSecSuccess else {
            throw LauncherError("Could not store the signing key in the keychain (\(added)).")
        }
        log("signing: generated a keychain key")
        return key
    }
}

struct OutsideChanges: Equatable {
    struct File: Equatable {
        let status: String
        let path: String

        var kind: String {
            switch status.prefix(1) {
            case "A": return "added"
            case "D": return "removed"
            default: return "changed"
            }
        }
    }

    let head: String
    let tree: String
    let files: [File]
}
