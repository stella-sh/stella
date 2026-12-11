import Foundation
import LauncherUI
import Security

final class SharedHost {
    let git: GitTool
    let signer: TreeSigner
    let app: URL
    var progress: ((String, Double, Double) -> Void)?
    var fetchPublished: (() throws -> String)?
    var noteReturnedFrom: ((String) -> Void)?
    var forgetDeps: (() -> Void)?
    var root: URL? {
        didSet {
            free(rootPath)
            rootPath = root.map { strdup($0.path)! }
            raw.pointee.root = UnsafePointer(rootPath)
        }
    }
    var hasKnownGood: (() -> Bool)?
    var takePublished: ((String) throws -> Void)?
    var knownGoodAllowed: ((String) -> Bool)?
    var goBack: ((Bool) throws -> Bool)?
    var restoring: ((String, Double, Double) -> Void)?
    private var rootPath: UnsafeMutablePointer<CChar>?
    var error = ""
    private let appPath: UnsafeMutablePointer<CChar>
    private let publishedRef: UnsafeMutablePointer<CChar>
    private let raw: UnsafeMutablePointer<SkHost>

    init(git: GitTool, signer: TreeSigner, app: URL) {
        self.git = git
        self.signer = signer
        self.app = app
        appPath = strdup(app.path)!
        publishedRef = strdup("refs/remotes/\(Pins.upstreamRemoteName)/\(Pins.upstreamBranch)")!
        raw = UnsafeMutablePointer<SkHost>.allocate(capacity: 1)
        raw.initialize(to: SkHost())
        raw.pointee.ctx = Unmanaged.passUnretained(self).toOpaque()
        raw.pointee.kind = SK_HOST_MACOS
        raw.pointee.app = UnsafePointer(appPath)
        raw.pointee.sep = CChar(UInt8(ascii: "/"))
        raw.pointee.pid = Int(getpid())
        rootPath = strdup(signer.root.path)
        raw.pointee.root = UnsafePointer(rootPath)
        raw.pointee.git = { h, args, env, out in
            let host = SharedHost.of(h)
            guard let out else { return -1 }
            var argv: [String] = [], extra: [String: String] = [:]
            var i = 0
            while let arg = args?[i] { argv.append(String(cString: arg)); i += 1 }
            i = 0
            while let pair = env?[i] {
                let text = String(cString: pair)
                if let eq = text.firstIndex(of: "=") { extra[String(text[..<eq])] = String(text[text.index(after: eq)...]) }
                i += 1
            }
            do {
                let result = try host.git.raw(argv, cwd: host.app, extraEnv: extra)
                out.pointee.code = result.code
                out.pointee.out = SharedHost.copy(result.stdoutBytes)
                out.pointee.out_len = result.stdoutBytes.count
                out.pointee.err = strdup(result.stderr)
                guard out.pointee.out != nil, out.pointee.err != nil else {
                    host.error = "out of memory"
                    return -1
                }
                return 0
            } catch {
                host.error = "\(error)"
                return -1
            }
        }
        raw.pointee.sign = { h, tree in
            let host = SharedHost.of(h)
            do { return strdup(try host.signer.signature(tree: SharedHost.text(tree))) } catch {
                host.error = "\(error)"
                return nil
            }
        }
        raw.pointee.verify = { h, tree, note in
            SharedHost.of(h).signer.verify(tree: SharedHost.text(tree), note: SharedHost.text(note)) ? 1 : 0
        }
        raw.pointee.tree_key = { h, p256Public, seed in
            guard let p256Public, let seed else { return 0 }
            let key = SharedHost.of(h).signer.treeKey()
            key.p256Public.copyBytes(to: p256Public, count: 65)
            guard let secret = key.seed else { return 1 }
            secret.copyBytes(to: seed, count: 32)
            return 2
        }
        raw.pointee.p256_sign = { h, message, len, signature in
            guard let message, let signature,
                  let made = SharedHost.of(h).signer.p256Sign(Data(bytes: message, count: len)), made.count == 64
            else { return 0 }
            made.copyBytes(to: signature, count: 64)
            return 1
        }
        raw.pointee.p256_verify = { h, message, len, signature in
            guard let message, let signature else { return 0 }
            return SharedHost.of(h).signer.p256Verify(Data(bytes: message, count: len), Data(bytes: signature, count: 64)) ? 1 : 0
        }
        raw.pointee.random = { _, out, len in
            guard let out else { return 0 }
            return SecRandomCopyBytes(kSecRandomDefault, len, out) == errSecSuccess ? 1 : 0
        }
        raw.pointee.log = { _, line in log(SharedHost.text(line)) }
        raw.pointee.progress = { h, status, from, to in SharedHost.of(h).progress?(SharedHost.text(status), from, to) }
        raw.pointee.fail = { h, message in SharedHost.of(h).error = SharedHost.text(message) }
        raw.pointee.error = { h in SharedHost.of(h).errorText() }
        raw.pointee.read_file = { _, path, len in
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: SharedHost.text(path))),
                  let copied = SharedHost.copy(data) else { return nil }
            len?.pointee = data.count
            return copied
        }
        raw.pointee.write_file = { h, path, data, len in
            do {
                try (data.map { Data(bytes: $0, count: len) } ?? Data()).write(to: URL(fileURLWithPath: SharedHost.text(path)),
                                                                              options: .atomic)
                return 0
            } catch {
                SharedHost.of(h).error = "\(error)"
                return -1
            }
        }
        raw.pointee.remove_file = { h, path in
            do { try FileManager.default.removeItem(atPath: SharedHost.text(path)) } catch let error as NSError {
                if error.code == NSFileNoSuchFileError { return 1 }
                SharedHost.of(h).error = "\(error)"
                return -1
            }
            return 0
        }
        raw.pointee.remove_dir = { _, path in
            let fm = FileManager.default, dir = SharedHost.text(path)
            return (try? fm.contentsOfDirectory(atPath: dir))?.isEmpty == true && (try? fm.removeItem(atPath: dir)) != nil ? 0 : -1
        }
        raw.pointee.file_kind = { _, path in
            guard let type = (try? FileManager.default.attributesOfItem(atPath: SharedHost.text(path)))?[.type]
                as? FileAttributeType else { return Int32(SK_FILE_NONE) }
            return Int32(type == .typeRegular ? SK_FILE_REGULAR : SK_FILE_OTHER)
        }
        raw.pointee.copy_file = { h, from, to in
            do {
                try FileManager.default.copyItem(atPath: SharedHost.text(from), toPath: SharedHost.text(to))
                return 0
            } catch {
                SharedHost.of(h).error = "\(error)"
                return -1
            }
        }
        raw.pointee.now_ms = { _ in Date().timeIntervalSince1970 * 1000 }
        raw.pointee.published_ref = UnsafePointer(publishedRef)
        raw.pointee.fetch_published = { h in
            let host = SharedHost.of(h)
            do {
                guard let fetch = host.fetchPublished else { throw LauncherError("nothing to fetch the published version with") }
                return strdup(try fetch())
            } catch {
                host.error = "\(error)"
                return nil
            }
        }
        raw.pointee.note_returned_from = { h, head in SharedHost.of(h).noteReturnedFrom?(SharedHost.text(head)) }
        raw.pointee.forget_deps = { h in SharedHost.of(h).forgetDeps?() }
        raw.pointee.iso_now = { _ in strdup(ISO8601DateFormatter().string(from: Date())) }
        raw.pointee.has_known_good = { h in SharedHost.of(h).hasKnownGood?() == true ? 1 : 0 }
        raw.pointee.take_published = { h, tip in
            let host = SharedHost.of(h)
            do {
                try host.takePublished?(SharedHost.text(tip))
                return 0
            } catch {
                host.error = "\(error)"
                return -1
            }
        }
        raw.pointee.known_good_allowed = { h, commit in
            SharedHost.of(h).knownGoodAllowed?(SharedHost.text(commit)) == false ? 0 : 1
        }
        raw.pointee.go_back = { h, automatic in
            let host = SharedHost.of(h)
            do {
                guard let goBack = host.goBack else { throw LauncherError("nothing to go back with") }
                return try goBack(automatic != 0) ? 0 : 1
            } catch {
                host.error = "\(error)"
                return -1
            }
        }
        raw.pointee.restoring = { h, status, from, to in SharedHost.of(h).restoring?(SharedHost.text(status), from, to) }
    }

    deinit {
        free(errorBuffer)
        free(appPath)
        free(publishedRef)
        free(rootPath)
        raw.deinitialize(count: 1)
        raw.deallocate()
    }

    private var errorBuffer: UnsafeMutablePointer<CChar>?
    private static let outOfMemory: StaticString = "out of memory"
    private func errorText() -> UnsafePointer<CChar> {
        free(errorBuffer)
        errorBuffer = strdup(error)
        if let errorBuffer { return UnsafePointer(errorBuffer) }
        return UnsafeRawPointer(SharedHost.outOfMemory.utf8Start).assumingMemoryBound(to: CChar.self)
    }

    private static func text(_ p: UnsafePointer<CChar>?) -> String { p.map { String(cString: $0) } ?? "" }

    private static func of(_ h: UnsafePointer<SkHost>?) -> SharedHost {
        Unmanaged<SharedHost>.fromOpaque(h!.pointee.ctx).takeUnretainedValue()
    }

    private static func copy(_ data: Data) -> UnsafeMutablePointer<CChar>? {
        guard let out = malloc(data.count + 1)?.assumingMemoryBound(to: CChar.self) else { return nil }
        data.withUnsafeBytes { bytes in if let base = bytes.baseAddress { memcpy(out, base, data.count) } }
        out[data.count] = 0
        return out
    }

    /// A shared step run with this host, kept alive until it returns (Swift may otherwise end a
    /// host's life after its last use, freeing the vtable C still reads).
    func call<T>(_ body: (UnsafePointer<SkHost>) throws -> T) rethrows -> T {
        try withExtendedLifetime(self) { try body(UnsafePointer(raw)) }
    }

    func take(_ made: UnsafeMutablePointer<CChar>?) throws -> String {
        guard let made else { throw LauncherError(error) }
        defer { free(made) }
        return String(cString: made)
    }
}

extension TreeSigner {
    @discardableResult
    func signCommit(git: GitTool, app: URL, commit: String) throws -> String {
        let host = SharedHost(git: git, signer: self, app: app)
        return try host.take(host.call { sk_sign_commit($0, commit) })
    }
}

enum InterruptedMove {
    static func settle(git: GitTool, signer: TreeSigner, app: URL) {
        SharedHost(git: git, signer: signer, app: app).call { sk_settle_interrupted_move($0) }
    }

    static func advance(git: GitTool, signer: TreeSigner, app: URL, to: String) throws {
        let host = SharedHost(git: git, signer: signer, app: app)
        guard host.call({ sk_advance_head($0, to) }) == 0 else { throw LauncherError(host.error) }
    }
}