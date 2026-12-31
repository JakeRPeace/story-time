import Foundation

enum ReaderClipInvocation {
  static let marker = String(repeating: "a", count: 64)

  // Phase 1 accepts exactly one synthetic URL. Comparing the complete wire
  // representation also rejects extra credentials, duplicates and escaped data.
  static func matchesProbe(_ url: URL?) -> Bool {
    url?.absoluteString == "https://story.peaces.lol/invite#token=" + marker
  }
}
