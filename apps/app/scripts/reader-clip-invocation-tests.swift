import Foundation

@main
enum ReaderClipInvocationTests {
  static func main() {
    let base = "https://story.peaces.lol/invite"
    let marker = String(repeating: "a", count: 64)
    let validToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    let fragment = "#token=" + marker

    precondition(ReaderClipInvocation.matchesProbe(URL(string: base + fragment)))
    precondition(!ReaderClipInvocation.matchesProbe(nil))
    precondition(ReaderClipInvocation.extractToken(from: URL(string: base + fragment)) == marker)
    precondition(ReaderClipInvocation.extractToken(from: URL(string: base + "/#token=" + validToken)) == validToken)
    precondition(ReaderClipInvocation.extractToken(from: nil) == nil)

    let invalid = [
      base,
      base + "#token=",
      base + "?token=" + marker,
      base + "?code=fixture" + fragment,
      base + fragment + "&token=" + marker,
      base + fragment + "&extra=fixture",
      base + "#token=" + marker.uppercased(),
      base + "#token=%61" + String(marker.dropFirst()),
      base + String(fragment.dropLast()),
      base + fragment + "a",
      base + "/extra" + fragment,
      "http://story.peaces.lol/invite" + fragment,
      "https://story.peaces.lol:443/invite" + fragment,
      "https://story.peaces.lol.example.com/invite" + fragment,
      "https://fixture@story.peaces.lol/invite" + fragment,
      "https://story.peaces.lol/auth/callback" + fragment,
    ]
    for candidate in invalid {
      precondition(ReaderClipInvocation.extractToken(from: URL(string: candidate)) == nil,
                   "Expected rejection for \(candidate)")
    }

    // Preview response parsing
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{\"valid\":true,\"deliveryMode\":\"link\"}".utf8))
        == .valid(deliveryMode: "link")
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{\"valid\":true,\"deliveryMode\":\"email\"}".utf8))
        == .valid(deliveryMode: "email")
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{\"valid\":true}".utf8))
        == .valid(deliveryMode: nil)
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{\"valid\":false}".utf8))
        == .invalid
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{\"valid\":false,\"unavailable\":true}".utf8))
        == .unavailable
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 503, data: Data("{\"valid\":false}".utf8))
        == .unavailable
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("{}".utf8))
        == .unavailable
    )
    precondition(
      ReaderClipInvocation.parsePreviewResponse(statusCode: 200, data: Data("not-json".utf8))
        == .unavailable
    )

    // Keychain payload encoding & TTL validation
    let nowMs: Int64 = 1_735_600_000_000
    guard let encoded = ReaderClipKeychainPayload.encode(token: validToken, savedAtMs: nowMs) else {
      preconditionFailure("Expected valid payload encoding")
    }
    precondition(ReaderClipKeychainPayload.encode(token: "short", savedAtMs: nowMs) == nil)
    precondition(ReaderClipKeychainPayload.encode(token: validToken, savedAtMs: 0) == nil)
    precondition(
      ReaderClipKeychainPayload.decode(encoded, nowMs: nowMs + 60_000)
        == .valid(.init(token: validToken, savedAtMs: nowMs))
    )
    precondition(
      ReaderClipKeychainPayload.decode(encoded, nowMs: nowMs + ReaderClipKeychainPayload.maxAgeMs + 1)
        == .expired
    )
    precondition(
      ReaderClipKeychainPayload.decode(encoded, nowMs: nowMs - ReaderClipKeychainPayload.maxFutureSkewMs - 1)
        == .corrupt
    )
    precondition(
      ReaderClipKeychainPayload.decode(Data("{\"v\":2,\"token\":\"\(validToken)\",\"savedAtMs\":\(nowMs)}".utf8), nowMs: nowMs)
        == .corrupt
    )
    precondition(
      ReaderClipKeychainPayload.decode(Data("corrupt".utf8), nowMs: nowMs) == .corrupt
    )

    print("Reader Clip invocation and payload checks passed.")
  }
}
