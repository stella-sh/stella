// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "live-ears",
  platforms: [.macOS(.v15)],
  dependencies: [.package(url: "https://github.com/FluidInference/FluidAudio.git", revision: "7e73ea3099706a21cf06e478c4440d1e9cdd0830")],
  targets: [
    .executableTarget(name: "live-ears", dependencies: [.product(name: "FluidAudio", package: "FluidAudio")], path: ".", exclude: [], sources: ["Ears.swift"], swiftSettings: [.swiftLanguageMode(.v5)])
  ]
)