import Foundation

@main
enum ReaderClipInvocationTests {
  static func main() {
    let base = "https://story.peaces.lol/invite"
    let marker = String(repeating: "a", count: 64)
    let fragment = "#token=" + marker
    precondition(ReaderClipInvocation.matchesProbe(URL(string: base + fragment)))
    precondition(!ReaderClipInvocation.matchesProbe(nil))

    let invalid = [
      base,
      base + "#token=",
      base + "?token=" + marker,
      base + "?code=fixture" + fragment,
      base + fragment + "&token=" + marker,
      base + fragment + "&extra=fixture",
      base + "#token=" + String(repeating: "b", count: 64),
      base + "#token=" + marker.uppercased(),
      base + "#token=%61" + String(marker.dropFirst()),
      base + String(fragment.dropLast()),
      base + fragment + "a",
      base + "/" + fragment,
      "http://story.peaces.lol/invite" + fragment,
      "https://story.peaces.lol:443/invite" + fragment,
      "https://story.peaces.lol.example.com/invite" + fragment,
      "https://fixture@story.peaces.lol/invite" + fragment,
      "https://story.peaces.lol/auth/callback" + fragment,
    ]
    for candidate in invalid {
      precondition(!ReaderClipInvocation.matchesProbe(URL(string: candidate)))
    }
    print("Reader Clip invocation checks passed.")
  }
}
