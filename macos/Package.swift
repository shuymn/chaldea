// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Chaldea",
    platforms: [.macOS("14.4")],
    products: [.executable(name: "Chaldea", targets: ["ChaldeaApp"])],
    targets: [
        .target(name: "ChaldeaShell"),
        .executableTarget(name: "ChaldeaApp", dependencies: ["ChaldeaShell"]),
        .testTarget(name: "ChaldeaShellTests", dependencies: ["ChaldeaShell"]),
    ]
)
