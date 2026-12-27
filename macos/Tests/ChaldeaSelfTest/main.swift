import Foundation

let arguments = CommandLine.arguments.dropFirst()
if arguments.first == Agent.argument {
    Agent.serve()
}
guard arguments.count == 1, let path = arguments.first,
    FileManager.default.fileExists(atPath: path)
else {
    FileHandle.standardError.write(Data("usage: ChaldeaSelfTest <path to Chaldea.app>\n".utf8))
    exit(EX_USAGE)
}
SelfTest.run(app: URL(fileURLWithPath: path).standardizedFileURL)
