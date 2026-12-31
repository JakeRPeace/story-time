import Foundation

enum ReaderClipKeychainPayload {
  static let service = "com.alipeace.familystory.reader-clip.handoff"
  static let account = "pending-invitation-v1"
  static let label = "storytime-reader-invitation"
  static let version = 1
  static let maxAgeMs: Int64 = 7 * 24 * 60 * 60 * 1000
  static let maxFutureSkewMs: Int64 = 5 * 60 * 1000

  struct Entry: Equatable, Sendable {
    let token: String
    let savedAtMs: Int64
  }

  enum DecodeResult: Equatable, Sendable {
    case valid(Entry)
    case expired
    case corrupt
  }

  private struct WireEntry: Codable {
    let v: Int
    let token: String
    let savedAtMs: Int64
  }

  static func isLowercaseHexToken(_ value: String) -> Bool {
    guard value.utf8.count == 64 else { return false }
    for byte in value.utf8 {
      let isDigit = byte >= 48 && byte <= 57
      let isLowerHex = byte >= 97 && byte <= 102
      if !isDigit && !isLowerHex { return false }
    }
    return true
  }

  static func encode(token: String, savedAtMs: Int64) -> Data? {
    guard isLowercaseHexToken(token), savedAtMs > 0 else { return nil }
    return try? JSONEncoder().encode(WireEntry(v: version, token: token, savedAtMs: savedAtMs))
  }

  static func decode(_ data: Data, nowMs: Int64) -> DecodeResult {
    guard let wire = try? JSONDecoder().decode(WireEntry.self, from: data),
          wire.v == version,
          isLowercaseHexToken(wire.token),
          wire.savedAtMs > 0 else {
      return .corrupt
    }
    if wire.savedAtMs > nowMs + maxFutureSkewMs { return .corrupt }
    if nowMs - wire.savedAtMs > maxAgeMs { return .expired }
    return .valid(Entry(token: wire.token, savedAtMs: wire.savedAtMs))
  }
}
