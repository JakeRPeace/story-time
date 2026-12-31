import Foundation

@main
enum ReaderClipHandoffTests {
  enum Failure: Error { case locked }

  static func main() throws {
    let tokenA = String(repeating: "a", count: 64)
    let tokenB = String(repeating: "b", count: 64)
    let nowMs: Int64 = 1_735_600_000_000

    var stored: Data?
    var deletes = 0
    var locked = false

    func readRaw() throws -> Data? {
      if locked { throw Failure.locked }
      return stored
    }
    func deleteItem() throws {
      if locked { throw Failure.locked }
      deletes += 1
      stored = nil
    }

    // Empty store
    let emptyPeek = try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs)
    precondition(emptyPeek == nil)
    precondition(deletes == 0)

    // Valid item peeks cleanly without deleting
    stored = HandoffKeychainLogic.encode(token: tokenA, savedAtMs: nowMs - 10_000)
    let peeked = try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs)
    precondition(peeked == .init(token: tokenA, savedAtMs: nowMs - 10_000))
    precondition(deletes == 0 && stored != nil)

    // Locked Keychain throws without deleting source
    locked = true
    do {
      _ = try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs)
      preconditionFailure("Expected locked Keychain error")
    } catch Failure.locked {}
    locked = false
    precondition(stored != nil && deletes == 0)

    // Acknowledge with a DIFFERENT token preserves the newer item
    let mismatchedAck = try HandoffKeychainLogic.acknowledge(
      expectedToken: tokenB, readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs
    )
    precondition(mismatchedAck == false)
    precondition(stored != nil && deletes == 0)

    // Acknowledge with the MATCHING token deletes it
    let matchedAck = try HandoffKeychainLogic.acknowledge(
      expectedToken: tokenA, readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs
    )
    precondition(matchedAck == true)
    precondition(stored == nil && deletes == 1)

    // Repeat acknowledge is idempotent when already gone
    let repeatAck = try HandoffKeychainLogic.acknowledge(
      expectedToken: tokenA, readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs
    )
    precondition(repeatAck == true)
    precondition(deletes == 1)

    // Expired item is cleaned up on peek
    stored = HandoffKeychainLogic.encode(token: tokenB, savedAtMs: nowMs - HandoffKeychainLogic.maxAgeMs - 1)
    let expiredPeek = try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs)
    precondition(expiredPeek == nil)
    precondition(stored == nil && deletes == 2)

    // Corrupt item is cleaned up on peek
    stored = Data("not-valid-json".utf8)
    let corruptPeek = try HandoffKeychainLogic.peek(readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs)
    precondition(corruptPeek == nil)
    precondition(stored == nil && deletes == 3)

    // Invalid expectedToken never deletes a valid item
    stored = HandoffKeychainLogic.encode(token: tokenB, savedAtMs: nowMs)
    let invalidAck = try HandoffKeychainLogic.acknowledge(
      expectedToken: "not-a-valid-token", readRaw: readRaw, deleteItem: deleteItem, nowMs: nowMs
    )
    precondition(invalidAck == false)
    precondition(stored != nil && deletes == 3)

    print("Reader Clip Keychain handoff logic checks passed.")
  }
}
