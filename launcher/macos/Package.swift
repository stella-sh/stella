// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "StellaLauncher",
    platforms: [.macOS(.v12)],
    targets: [
        .target(
            name: "LauncherUI",
            path: "Sources/LauncherUI",
            exclude: ["pq/mldsa-native"],
            publicHeadersPath: "include"
        ),
        .executableTarget(
            name: "StellaLauncher",
            dependencies: ["LauncherUI"],
            path: "Sources/StellaLauncher",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("CoreText"),
                .linkedFramework("CryptoKit"),
                .linkedFramework("Security"),
            ]
        ),
    ]
)
