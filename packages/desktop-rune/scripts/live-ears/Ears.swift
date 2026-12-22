import FluidAudio
import Foundation

// Turns short clips of speech into words on this Mac's Neural Engine, for as long as the copy of Stella that started it
// runs. In: a clip's number and size in bytes (32 bits each), then 16 kHz 16-bit sound. Out: one line of JSON per answer.
// The first run fetches the model (about 480 MB) and prepares it, which takes a minute or two; later ones take a moment.
@main struct Ears {
  static let shortest = 16_000

  static func read(_ count: Int) -> Data? {
    var data = Data()
    while data.count < count {
      guard let more = try? FileHandle.standardInput.read(upToCount: count - data.count), !more.isEmpty else { return nil }
      data.append(more)
    }
    return data
  }

  static func say(_ line: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: line) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
  }

  static func main() async throws {
    let asr = AsrManager(config: .default, models: try await AsrModels.downloadAndLoad(version: .ultra))
    func words(_ clip: [Float]) async -> String? {
      var state = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
      let padded = clip.count < shortest ? clip + [Float](repeating: 0, count: shortest - clip.count) : clip
      return try? await asr.transcribe(padded, decoderState: &state).text
    }
    _ = await words([])
    say(["ready": true])
    while let head = read(8) {
      let (id, size) = head.withUnsafeBytes { ($0.load(as: UInt32.self), Int($0.load(fromByteOffset: 4, as: UInt32.self))) }
      guard let sound = read(size) else { return }
      let clip = sound.withUnsafeBytes { $0.bindMemory(to: Int16.self).map { Float($0) / 32_768 } }
      let text = await words(clip)
      say(["id": Int(id), "text": text ?? NSNull()])
    }
  }
}