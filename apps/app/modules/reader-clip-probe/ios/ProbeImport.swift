#if DEBUG
import Foundation

// Keep the import order testable independently of iOS Keychain availability.
enum ProbeImport {
  static let marker = Data(String(repeating: "a", count: 64).utf8)
  static let receipt = Data("imported-v1".utf8)

  static func run(
    markerData: Data?,
    readReceipt: () throws -> Data?,
    saveReceipt: (Data) throws -> Void,
    clearMarker: () throws -> Void
  ) throws -> String {
    let stored = try readReceipt()
    if let stored, stored != receipt { return "invalid" }
    guard let markerData else { return stored == nil ? "missing" : "restored" }
    guard markerData == marker else { return "invalid" }

    // A crash between the write and the acknowledgement leaves both items.
    // Replay only the acknowledgement, never report a second fresh handoff.
    if stored == nil {
      try saveReceipt(receipt)
      guard try readReceipt() == receipt else { return "retry" }
    }
    try clearMarker()
    return stored == nil ? "imported" : "restored"
  }
}
#endif
