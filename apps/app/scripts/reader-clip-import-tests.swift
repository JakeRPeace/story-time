import Foundation

@main
enum ReaderClipImportTests {
  enum Failure: Error { case interrupted }

  static func main() throws {
    var item: Data?
    var receipt: Data?
    var writes = 0
    var acknowledgements = 0
    var failWrite = false
    var failClear = false
    var dropWrite = false

    func check() throws -> String {
      try ProbeImport.run(markerData: item, readReceipt: { receipt }, saveReceipt: { data in
        if failWrite { throw Failure.interrupted }
        if dropWrite { return }
        writes += 1
        receipt = data
      }, clearMarker: {
        precondition(receipt == ProbeImport.receipt)
        if failClear { throw Failure.interrupted }
        acknowledgements += 1
        item = nil
      })
    }
    func expect(_ status: String) throws {
      let result = try check()
      precondition(result == status)
    }
    try expect("missing")
    item = Data("unexpected".utf8)
    try expect("invalid")
    item = Data(ReaderClipInvocation.marker.utf8)
    failWrite = true
    do { _ = try check(); preconditionFailure() } catch Failure.interrupted {}
    failWrite = false
    dropWrite = true
    try expect("retry")
    dropWrite = false
    precondition(writes == 0 && acknowledgements == 0 && item != nil)
    failClear = true
    do { _ = try check(); preconditionFailure() } catch Failure.interrupted {}
    failClear = false
    precondition(writes == 1 && acknowledgements == 0 && item != nil)
    try expect("restored")
    try expect("restored")
    precondition(writes == 1 && acknowledgements == 1 && item == nil)
    receipt = nil
    item = Data(ReaderClipInvocation.marker.utf8)
    try expect("imported")
    try expect("restored")
    precondition(writes == 2 && acknowledgements == 2 && item == nil)
    receipt = Data("corrupt".utf8)
    item = ProbeImport.marker
    try expect("invalid")
    precondition(item != nil)
    print("Reader Clip receipt and interruption checks passed.")
  }
}
