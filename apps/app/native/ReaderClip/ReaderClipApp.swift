import Foundation
import Security
import StoreKit
import SwiftUI

@main
struct ReaderClipApp: App {
  var body: some Scene {
    WindowGroup {
      ReaderClipView()
    }
  }
}

/// Device-only Keychain storage readable by the corresponding full Storytime app on iOS 15.4+.
/// Never logs tokens or stores family details.
private enum ClipHandoffKeychain {
  private static var baseQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: ReaderClipKeychainPayload.service,
      kSecAttrAccount as String: ReaderClipKeychainPayload.account,
      kSecAttrLabel as String: ReaderClipKeychainPayload.label,
      kSecAttrSynchronizable as String: false,
    ]
  }

  static func save(token: String, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
    guard let payload = ReaderClipKeychainPayload.encode(token: token, savedAtMs: nowMs) else {
      return false
    }
    let deleteStatus = SecItemDelete(baseQuery as CFDictionary)
    guard deleteStatus == errSecSuccess || deleteStatus == errSecItemNotFound else {
      return false
    }
    var insertQuery = baseQuery
    insertQuery[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    insertQuery[kSecValueData as String] = payload
    guard SecItemAdd(insertQuery as CFDictionary, nil) == errSecSuccess else {
      return false
    }
    // Confirm the saved item reads back intact before presenting installation.
    var readQuery = baseQuery
    readQuery[kSecReturnData as String] = true
    var item: CFTypeRef?
    guard SecItemCopyMatching(readQuery as CFDictionary, &item) == errSecSuccess,
          let storedData = item as? Data,
          case .valid(let entry) = ReaderClipKeychainPayload.decode(storedData, nowMs: nowMs),
          entry.token == token else {
      return false
    }
    return true
  }

  static func clear() -> Bool {
    let status = SecItemDelete(baseQuery as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }
}

private enum PreviewClient {
  static func check(token: String) async -> ReaderClipInvocation.PreviewOutcome {
    guard let body = try? JSONSerialization.data(withJSONObject: ["token": token]) else {
      return .unavailable
    }
    var request = URLRequest(url: ReaderClipInvocation.previewEndpoint)
    request.httpMethod = "POST"
    request.timeoutInterval = 10
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = body

    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCache = nil
    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }

    do {
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { return .unavailable }
      return ReaderClipInvocation.parsePreviewResponse(statusCode: http.statusCode, data: data)
    } catch {
      return .unavailable
    }
  }
}

private enum ClipStage: Equatable {
  case waiting
  case invalidLink
  case checking
  case readyToSave
  case invalidInvitation
  case checkFailed
  case saving
  case saveFailed
  case saved
}

private struct ReaderClipView: View {
  @State private var stage: ClipStage = .waiting
  @State private var token: String?
  @State private var invocationId = UUID()
  @State private var showAppStoreOverlay = false

  private let parchment = Color(red: 243 / 255, green: 234 / 255, blue: 219 / 255)
  private let card = Color(red: 255 / 255, green: 253 / 255, blue: 247 / 255)
  private let hairline = Color(red: 226 / 255, green: 211 / 255, blue: 191 / 255)
  private let navy = Color(red: 29 / 255, green: 44 / 255, blue: 60 / 255)
  private let ink = Color(red: 56 / 255, green: 59 / 255, blue: 67 / 255)

  var body: some View {
    ScrollView {
      VStack(spacing: 20) {
        Image(systemName: "book.fill")
          .font(.largeTitle)
          .foregroundStyle(navy)
          .accessibilityHidden(true)

        Text(heading)
          .font(.system(.title, design: .serif).bold())
          .foregroundStyle(navy)
          .accessibilityAddTraits(.isHeader)

        if stage == .checking || stage == .saving {
          ProgressView()
            .tint(navy)
        }

        Text(bodyText)
          .font(.body)
          .foregroundStyle(ink)
          .fixedSize(horizontal: false, vertical: true)

        actions
      }
      .multilineTextAlignment(.center)
      .frame(maxWidth: 420)
      .padding(28)
      .background(card, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 20, style: .continuous)
          .stroke(hairline, lineWidth: 1)
      )
      .padding(24)
      .frame(maxWidth: .infinity)
    }
    .background(parchment.ignoresSafeArea())
    .appStoreOverlay(isPresented: $showAppStoreOverlay) {
      SKOverlay.AppClipConfiguration(position: .bottom)
    }
    .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
      handleIncoming(activity.webpageURL)
    }
    .onOpenURL { url in
      handleIncoming(url)
    }
  }

  @ViewBuilder
  private var actions: some View {
    switch stage {
    case .readyToSave:
      Button("Save invitation") { saveInvitation() }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .tint(navy)
        .foregroundStyle(.white)
        .accessibilityIdentifier("reader-clip-save")
    case .checkFailed:
      Button("Try again") { verifyCurrentToken() }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .tint(navy)
        .foregroundStyle(.white)
        .accessibilityIdentifier("reader-clip-retry-check")
    case .saveFailed:
      Button("Try again") { saveInvitation() }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .tint(navy)
        .foregroundStyle(.white)
        .accessibilityIdentifier("reader-clip-retry-save")
    case .saved:
      Button("Get Storytime") { showAppStoreOverlay = true }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .tint(navy)
        .foregroundStyle(.white)
        .accessibilityIdentifier("reader-clip-get-app")
    default:
      EmptyView()
    }
  }

  private var heading: String {
    switch stage {
    case .readyToSave, .saving, .saveFailed:
      return "You’ve been invited to be a Reader! ❤️"
    case .saved:
      return "Invitation saved! ❤️"
    case .invalidInvitation:
      return "Invitation unavailable"
    default:
      return "Storytime"
    }
  }

  private var bodyText: String {
    switch stage {
    case .waiting:
      return "Open your Storytime invitation link to begin."
    case .invalidLink:
      return "Open the full link from your message or email. If it has expired, ask the parent for a new link."
    case .checking:
      return "Checking your invitation…"
    case .readyToSave:
      return "Record yourself reading stories for someone you love, so they can watch them whenever they like. Save this invitation to carry it into Storytime."
    case .invalidInvitation:
      return "This invitation is no longer available. Ask the parent for a new link."
    case .checkFailed:
      return "We couldn’t check your invitation right now. Check your connection and try again."
    case .saving:
      return "Saving your invitation on this iPhone…"
    case .saveFailed:
      return "Couldn’t save your invitation on this iPhone. Unlock your iPhone and try again."
    case .saved:
      return "Install Storytime below. When you open it, your invitation will be waiting for you."
    }
  }

  private func handleIncoming(_ url: URL?) {
    let extracted = ReaderClipInvocation.extractToken(from: url)
    showAppStoreOverlay = false
    invocationId = UUID()
    guard let extracted else {
      token = nil
      stage = .invalidLink
      return
    }
    token = extracted
    verifyCurrentToken()
  }

  private func verifyCurrentToken() {
    guard let currentToken = token else {
      stage = .invalidLink
      return
    }
    let currentInvocation = invocationId
    stage = .checking
    Task { @MainActor in
      let outcome = await PreviewClient.check(token: currentToken)
      guard invocationId == currentInvocation else { return }
      switch outcome {
      case .valid:
        stage = .readyToSave
      case .invalid:
        _ = await Task.detached { ClipHandoffKeychain.clear() }.value
        guard invocationId == currentInvocation else { return }
        stage = .invalidInvitation
      case .unavailable:
        stage = .checkFailed
      }
    }
  }

  private func saveInvitation() {
    guard let currentToken = token, stage == .readyToSave || stage == .saveFailed else { return }
    let currentInvocation = invocationId
    stage = .saving
    Task { @MainActor in
      let ok = await Task.detached { ClipHandoffKeychain.save(token: currentToken) }.value
      guard invocationId == currentInvocation else { return }
      if ok {
        stage = .saved
        showAppStoreOverlay = true
      } else {
        stage = .saveFailed
      }
    }
  }
}
