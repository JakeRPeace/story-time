import ExpoModulesCore
import Foundation
import Security

public final class ReaderClipHandoffModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ReaderClipHandoff")

    AsyncFunction("peekPendingInvitation") { () -> [String: Any]? in
      guard let entry = try KeychainHandoffStore.peek() else { return nil }
      return [
        "token": entry.token,
        "savedAtMs": Double(entry.savedAtMs),
      ]
    }.runOnQueue(KeychainHandoffStore.queue)

    AsyncFunction("acknowledgePendingInvitation") { (expectedToken: String) -> Bool in
      return try KeychainHandoffStore.acknowledge(expectedToken: expectedToken)
    }.runOnQueue(KeychainHandoffStore.queue)

    AsyncFunction("clearPendingInvitation") { () -> Bool in
      try KeychainHandoffStore.deleteItem()
      return true
    }.runOnQueue(KeychainHandoffStore.queue)
  }
}

private enum KeychainHandoffStore {
  static let queue = DispatchQueue(label: "storytime.reader-clip-handoff")

  private static var baseQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: HandoffKeychainLogic.service,
      kSecAttrAccount as String: HandoffKeychainLogic.account,
      kSecAttrLabel as String: HandoffKeychainLogic.label,
      kSecAttrSynchronizable as String: false,
    ]
  }

  private static func nowMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
  }

  private static func readRaw() throws -> Data? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    return item as? Data
  }

  static func deleteItem() throws {
    let status = SecItemDelete(baseQuery as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
  }

  static func peek() throws -> HandoffKeychainLogic.Entry? {
    try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs())
  }

  static func acknowledge(expectedToken: String) throws -> Bool {
    try HandoffKeychainLogic.acknowledge(
      expectedToken: expectedToken,
      readRaw: readRaw,
      deleteItem: deleteItem,
      nowMs: nowMs()
    )
  }
}
