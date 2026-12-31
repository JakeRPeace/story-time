#if !DEBUG
#error("The synthetic ReaderClip target must be removed before release. Regenerate iOS without the probe flag.")
#endif

import Foundation
import Security
import SwiftUI

@main
struct ReaderClipApp: App {
  var body: some Scene {
    WindowGroup {
      ProbeView()
    }
  }
}

// The corresponding full app reads the Clip's default Keychain group on iOS
// 15.4+. Never write an incoming URL, production token or account identifier.
private enum ProbeStore {
  enum Result: Equatable, Sendable {
    case saved, stale, cleared, failed
  }

  static func perform(clear: Bool) -> Result {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "com.alipeace.familystory.reader-clip.probe",
      kSecAttrAccount as String: "marker-v1",
      kSecAttrLabel as String: "storytime-clip-probe",
      kSecAttrSynchronizable as String: false,
    ]
    if clear {
      let status = SecItemDelete(query as CFDictionary)
      return status == errSecSuccess || status == errSecItemNotFound ? .cleared : .failed
    }

    query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    query[kSecValueData as String] = Data(ReaderClipInvocation.marker.utf8)
    switch SecItemAdd(query as CFDictionary, nil) {
    case errSecSuccess: return .saved
    case errSecDuplicateItem: return .stale
    default: return .failed
    }
  }
}

private struct ProbeView: View {
  @State private var valid: Bool?
  @State private var result: ProbeStore.Result?
  @State private var busy = false
  @State private var invocation = UUID()

  private let navy = Color(red: 29 / 255, green: 44 / 255, blue: 60 / 255)

  var body: some View {
    ScrollView {
      VStack(spacing: 20) {
        Image(systemName: "book.fill")
          .font(.largeTitle)
          .accessibilityHidden(true)
        Text("Storytime")
          .font(.system(.largeTitle, design: .serif).bold())
          .accessibilityAddTraits(.isHeader)
        Text("App Clip handoff test").font(.headline)
        Text(message)
        if valid == true {
          if result != .saved && result != .stale {
            Button("Save test invitation") { perform(clear: false) }
              .buttonStyle(.borderedProminent)
              .foregroundStyle(.white)
              .tint(navy)
              .accessibilityIdentifier("reader-clip-save")
          }
          Button("Clear test data") { perform(clear: true) }
            .foregroundStyle(navy)
            .accessibilityIdentifier("reader-clip-clear")
        }
      }
      .disabled(busy)
      .multilineTextAlignment(.center)
      .frame(maxWidth: .infinity)
      .padding(32)
    }
    .foregroundStyle(navy)
    .background(Color(red: 243 / 255, green: 234 / 255, blue: 219 / 255).ignoresSafeArea())
    .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
      invocation = UUID()
      result = nil
      valid = ReaderClipInvocation.matchesProbe(activity.webpageURL)
    }
  }

  private var message: String {
    guard let valid else { return "Open the test link to begin." }
    guard valid else { return "The expected test link did not arrive. Nothing was saved." }
    if busy { return "Updating test data…" }
    switch result {
    case .saved: return "Test invitation saved. Install and open Storytime on this iPhone."
    case .stale: return "Earlier test data found. Clear it and save again before installing."
    case .cleared: return "Test data cleared. You can now save a fresh test invitation."
    case .failed: return "Couldn’t update the Keychain. Try again."
    case nil: return "Test link verified. Save it on this iPhone to check the handoff."
    }
  }

  private func perform(clear: Bool) {
    guard valid == true, !busy else { return }
    busy = true
    let current = invocation
    Task { @MainActor in
      let outcome = await Task.detached { ProbeStore.perform(clear: clear) }.value
      if invocation == current { result = outcome }
      busy = false
    }
  }
}
