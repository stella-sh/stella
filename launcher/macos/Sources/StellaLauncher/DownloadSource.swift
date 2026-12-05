import Darwin
import Foundation

/// Which stella.sh page this launcher was downloaded from, for Stella's first run: macOS keeps
/// the download's address with the app (the quarantine event a copy out of the downloaded disk
/// image carries, and Where From when it was unpacked from a download), and this passes the
/// stella.sh ones on in <root>/download-source, one per line, which install-source.ts reads ahead
/// of looking through Downloads (where the disk image may be gone by then). Nothing else is
/// passed on, and nothing happens when the app carries no download address.
enum DownloadSource {
    static func handOver(root: URL) {
        let file = root.appendingPathComponent("download-source")
        if FileManager.default.fileExists(atPath: file.path) { return }
        let bundle = Bundle.main.bundleURL
        var urls: [String] = []
        for url in whereFroms(bundle) + quarantineURLs(bundle) where isStellaAddress(url) && !urls.contains(url) {
            urls.append(url)
        }
        guard !urls.isEmpty else { return }
        let text = urls.prefix(8).joined(separator: "\n") + "\n"
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            try Data(text.utf8).write(to: file, options: .atomic)
            log("install: noted the stella.sh address this launcher was downloaded from")
        } catch {
            log("install: could not note the download address: \(error)")
        }
    }

    static func isStellaAddress(_ raw: String) -> Bool {
        guard raw.utf8.count <= 2048, !raw.unicodeScalars.contains(where: { $0.value <= 0x20 || $0.value == 0x7f }),
              let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              url.user == nil, url.password == nil, let host = url.host?.lowercased()
        else { return false }
        return host == "stella.sh" || host.hasSuffix(".stella.sh")
    }

    private static func xattr(_ url: URL, _ name: String) -> Data? {
        let size = getxattr(url.path, name, nil, 0, 0, 0)
        guard size > 0, size <= 1 << 16 else { return nil }
        var data = Data(count: size)
        let read = data.withUnsafeMutableBytes { getxattr(url.path, name, $0.baseAddress, size, 0, 0) }
        return read > 0 ? data.prefix(read) : nil
    }

    private static func whereFroms(_ url: URL) -> [String] {
        guard let data = xattr(url, "com.apple.metadata:kMDItemWhereFroms"),
              let list = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [Any]
        else { return [] }
        return list.compactMap { $0 as? String }
    }

    /// The download and page address of the quarantine event `com.apple.quarantine` names.
    private static func quarantineURLs(_ url: URL) -> [String] {
        guard let data = xattr(url, "com.apple.quarantine") else { return [] }
        let fields = String(decoding: data, as: UTF8.self).split(separator: ";", omittingEmptySubsequences: false)
        guard fields.count > 3 else { return [] }
        let event = fields[3].trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard event.count == 36, event.allSatisfy({ $0.isHexDigit || $0 == "-" }) else { return [] }
        let db = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Preferences/com.apple.LaunchServices.QuarantineEventsV2")
        guard FileManager.default.fileExists(atPath: db.path),
              let result = try? Shell.run(
                  "/usr/bin/sqlite3",
                  ["-readonly", db.path,
                   "SELECT LSQuarantineDataURLString, LSQuarantineOriginURLString FROM LSQuarantineEvent WHERE LSQuarantineEventIdentifier = '\(event)'"],
                  env: ["PATH": "/usr/bin:/bin"], timeout: 4),
              result.code == 0
        else { return [] }
        return result.stdout.split(whereSeparator: { $0 == "|" || $0 == "\n" })
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }
}
