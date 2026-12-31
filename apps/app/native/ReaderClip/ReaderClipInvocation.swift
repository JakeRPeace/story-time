import Foundation

enum ReaderClipInvocation {
  static let allowedHost = "story.peaces.lol"
  static let allowedPaths: Set<String> = ["/invite", "/invite/"]
  static let previewEndpoint = URL(string: "https://story.peaces.lol/api/invite-preview")!
  static let marker = String(repeating: "a", count: 64)

  enum PreviewOutcome: Equatable, Sendable {
    case valid(deliveryMode: String?)
    case invalid
    case unavailable
  }

  static func isValidToken(_ value: String) -> Bool {
    guard value.utf8.count == 64 else { return false }
    for byte in value.utf8 {
      let isDigit = byte >= 48 && byte <= 57
      let isLowerHex = byte >= 97 && byte <= 102
      if !isDigit && !isLowerHex { return false }
    }
    return true
  }

  /// Extract a single 64-char lowercase hex token from an exact trusted HTTPS /invite URL.
  /// Rejects query strings, mixed credentials, duplicate parameters, percent-encoding,
  /// uppercase hex, custom ports, and untrusted hosts or paths.
  static func extractToken(from url: URL?) -> String? {
    guard let url else { return nil }
    guard url.scheme?.lowercased() == "https",
          url.host?.lowercased() == allowedHost,
          url.port == nil,
          url.user == nil,
          url.password == nil,
          allowedPaths.contains(url.path) else {
      return nil
    }
    let raw = url.absoluteString
    if raw.contains("?") { return nil }
    let parts = raw.split(separator: "#", maxSplits: 2, omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    let fragment = parts[1]
    guard fragment.hasPrefix("token="), !fragment.contains("&") else { return nil }
    let token = String(fragment.dropFirst("token=".count))
    return isValidToken(token) ? token : nil
  }

  static func matchesProbe(_ url: URL?) -> Bool {
    url?.absoluteString == "https://story.peaces.lol/invite#token=" + marker
  }

  private struct PreviewBody: Decodable {
    let valid: Bool?
    let unavailable: Bool?
    let deliveryMode: String?
  }

  static func parsePreviewResponse(statusCode: Int, data: Data) -> PreviewOutcome {
    guard statusCode == 200 else { return .unavailable }
    guard let body = try? JSONDecoder().decode(PreviewBody.self, from: data) else {
      return .unavailable
    }
    if body.unavailable == true { return .unavailable }
    guard let valid = body.valid else { return .unavailable }
    if !valid { return .invalid }
    let mode = (body.deliveryMode == "link" || body.deliveryMode == "email") ? body.deliveryMode : nil
    return .valid(deliveryMode: mode)
  }
}
