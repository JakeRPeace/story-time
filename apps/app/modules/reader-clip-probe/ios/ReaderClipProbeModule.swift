import ExpoModulesCore
import Foundation
import Security

public final class ReaderClipProbeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ReaderClipProbe")
    #if DEBUG
    AsyncFunction("check") { () -> String in
      do { return try Probe.check() } catch { return "retry" }
    }.runOnQueue(Probe.queue)

    AsyncFunction("reset") { () -> String in
      do {
        try Probe.reset()
        return "reset"
      } catch {
        return "retry"
      }
    }.runOnQueue(Probe.queue)
    #endif
  }
}

#if DEBUG
// No argument or return value on the bridge can contain an invitation.
private enum Probe {
  static let queue = DispatchQueue(label: "storytime.reader-clip-probe")
  private static let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "com.alipeace.familystory.reader-clip.probe",
    kSecAttrAccount as String: "marker-v1",
    kSecAttrLabel as String: "storytime-clip-probe",
  ]

  private static func receiptURL() throws -> URL {
    let directory = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    )
    return directory.appendingPathComponent("reader-clip-probe-v1")
  }

  private static func clearMarker() throws {
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
  }

  static func check() throws -> String {
    var lookup = query
    lookup[kSecReturnData as String] = true
    var item: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &item)
    guard status == errSecSuccess || status == errSecItemNotFound else { return "retry" }
    let data = item as? Data
    if status == errSecSuccess && data == nil { return "invalid" }
    let url = try receiptURL()
    return try ProbeImport.run(
      markerData: data,
      readReceipt: {
        do { return try Data(contentsOf: url) }
        catch CocoaError.fileReadNoSuchFile { return nil }
      },
      saveReceipt: { try $0.write(to: url, options: [.atomic, .completeFileProtection]) },
      clearMarker: clearMarker
    )
  }

  static func reset() throws {
    try clearMarker()
    let url = try receiptURL()
    if FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
  }
}
#endif
