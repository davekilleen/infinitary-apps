import AVFAudio
import Foundation
import Testing
@testable import InfinitaryKit

/// The captain's report on iPhone 0.31.0: "first time i called, i spoke and it didn't hear me. second time i called it kept
/// showing "call dropped" after a few seconds, still not able to hear me at all". A call's sound must keep listening
/// through the changes iOS makes to its audio engine.
/// Data: iOS's own order of events. Turning voice processing on is a change iOS posts as
/// `AVAudioEngineConfigurationChange`, and when a route's channels or rate change iOS stops the engine, then posts the same
/// notice ("the engine stops, uninitializes itself, and issues this notification", Apple's documentation of the notice).
@Suite struct PhoneCallSoundKeeperTests {
    /// A call's engine as iOS runs one.
    final class Engine: PhoneCallSoundEngine, @unchecked Sendable {
        let center: NotificationCenter
        /// How many times iOS moves the route right after the engine starts, as it may while the call's sound opens.
        var movesAfterStart: Int
        var running = false
        var listens = 0
        var halts = 0
        /// Where iOS plays the call now; with no headset in, a voice call may start on the earpiece.
        var output: PhoneCallOutput
        /// The phone takes no move off the earpiece.
        var refusesLoudspeaker = false
        var toLoudspeakers = 0
        init(center: NotificationCenter, movesAfterStart: Int = 0, output: PhoneCallOutput = .loudspeaker) {
            self.center = center; self.movesAfterStart = movesAfterStart; self.output = output
            // Voice processing goes on as the engine is made, and iOS says so before it runs.
            center.post(name: .AVAudioEngineConfigurationChange, object: self)
        }
        var noticed: AnyObject { self }
        func listen() throws {
            listens += 1
            running = true
            if movesAfterStart > 0 { movesAfterStart -= 1; moveRoute() }
        }
        func halt() { running = false; halts += 1 }
        func play(_ pcm: Data) {}
        func cut() {}
        /// As `overrideOutputAudioPort(.speaker)` does: the call plays on the loudspeaker.
        func toLoudspeaker() throws {
            toLoudspeakers += 1
            if refusesLoudspeaker { throw PhoneError.unavailable }
            output = .loudspeaker
        }
        /// iOS plays the call on another output, then posts its notice of the route's change.
        func route(to output: PhoneCallOutput, notice: Notification.Name) {
            self.output = output
            center.post(name: notice, object: nil)
        }
        /// iOS stops the engine for the new route, then posts its notice.
        func moveRoute() {
            running = false
            center.post(name: .AVAudioEngineConfigurationChange, object: self)
        }
    }

    final class Made: @unchecked Sendable {
        private let lock = NSLock()
        private var engines: [Engine] = []
        func add(_ engine: Engine) { lock.withLock { engines.append(engine) } }
        var all: [Engine] { lock.withLock { engines } }
    }

    final class Played: @unchecked Sendable {
        private let lock = NSLock()
        private var outputs: [PhoneCallOutput] = []
        func add(_ output: PhoneCallOutput) { lock.withLock { outputs.append(output) } }
        var all: [PhoneCallOutput] { lock.withLock { outputs } }
    }

    /// The phone's notice that the call's sound moved to another output (`AVAudioSession.routeChangeNotification`).
    static let routes = Notification.Name("test route change")

    /// Everything the keeper was asked so far has run, and the main queue has said where the voice plays.
    static func settleSaid(_ keeper: PhoneCallSoundKeeper) async {
        await settle(keeper)
        await MainActor.run {}
    }

    /// Everything the keeper was asked so far has run.
    static func settle(_ keeper: PhoneCallSoundKeeper) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in keeper.use { _ in done.resume() } }
    }

    // The first call: the call came on, and the engine iOS stopped while the sound opened never listened again.
    @Test func aRouteMovedWhileTheSoundOpensLeavesItListening() async throws {
        let center = NotificationCenter(), made = Made()
        let keeper = PhoneCallSoundKeeper(label: "test call sound", changes: .AVAudioEngineConfigurationChange, center: center)
        try await keeper.open(make: { let engine = Engine(center: center, movesAfterStart: 1); made.add(engine); return engine }, lost: {})
        await Self.settle(keeper)
        let engine = try #require(made.all.first)
        #expect(engine.running, "The engine iOS stopped is still stopped, so the call hears nothing")
        #expect(engine.listens == 2)
        keeper.close()
        await Self.settle(keeper)
        #expect(!engine.running && engine.halts == 1)
    }

    // The second call: a route moved mid-call, and each new engine's voice processing set off another change, until one
    // failed and the call dropped.
    @Test func listeningAgainTurnsNothingOnSoNoChangeFollowsIt() async throws {
        let center = NotificationCenter(), made = Made()
        let keeper = PhoneCallSoundKeeper(label: "test call sound", changes: .AVAudioEngineConfigurationChange, center: center)
        // The call before's engine, already let go, whose notice comes late.
        let before = Engine(center: center)
        try await keeper.open(make: { let engine = Engine(center: center); made.add(engine); return engine }, lost: {})
        await Self.settle(keeper)
        let engine = try #require(made.all.first)
        #expect(engine.running && engine.listens == 1, "The notice of turning voice processing on came while it ran")

        before.moveRoute()
        await Self.settle(keeper)
        #expect(engine.listens == 1, "Another engine's notice moved this one")

        for moves in 1...3 {
            engine.moveRoute()
            await Self.settle(keeper)
            #expect(engine.running, "Stopped after \(moves) moves")
            #expect(engine.listens == 1 + moves)
        }
        #expect(made.all.count == 1, "Each move made a new engine and turned voice processing on again")
        keeper.close()
    }

    // INF-16277's plan, part iphone-call-speaker: "after voice processing turns on and after each route change, move
    // output that is on the built-in receiver to the loudspeaker (overrideOutputAudioPort(.speaker)), leaving wired, USB
    // and Bluetooth outputs alone; keep PhoneCallSoundKeeper's single-engine restart intact", and tell the home "their
    // output kind at the call's start and on each change".
    @Test func theVoiceLeavesTheEarpieceForTheLoudspeakerAndLeavesHeadsetsAlone() async throws {
        let center = NotificationCenter(), made = Made(), played = Played()
        let keeper = PhoneCallSoundKeeper(label: "test call sound", changes: .AVAudioEngineConfigurationChange,
                                          routes: Self.routes, center: center)
        try await keeper.open(make: { let engine = Engine(center: center, output: .earpiece); made.add(engine); return engine },
                              lost: {}, played: { played.add($0) })
        await Self.settleSaid(keeper)
        let engine = try #require(made.all.first)
        #expect(engine.output == .loudspeaker, "The first reply plays on the earpiece")
        #expect(played.all == [.loudspeaker])

        engine.route(to: .wired, notice: Self.routes)
        await Self.settleSaid(keeper)
        engine.route(to: .bluetooth, notice: Self.routes)
        await Self.settleSaid(keeper)
        #expect(engine.output == .bluetooth && engine.toLoudspeakers == 1, "A headset was moved to the loudspeaker")

        // The headset goes, and iOS puts the call back on the earpiece.
        engine.route(to: .earpiece, notice: Self.routes)
        await Self.settleSaid(keeper)
        #expect(engine.output == .loudspeaker && engine.toLoudspeakers == 2)
        // A notice that moved nothing says nothing again.
        center.post(name: Self.routes, object: nil)
        await Self.settleSaid(keeper)
        #expect(played.all == [.loudspeaker, .wired, .bluetooth, .loudspeaker])

        engine.moveRoute()
        await Self.settleSaid(keeper)
        #expect(engine.running && engine.listens == 2 && made.all.count == 1, "The move made a new engine")
        keeper.close()
        await Self.settle(keeper)
        center.post(name: Self.routes, object: nil)
        await Self.settleSaid(keeper)
        #expect(played.all.count == 4, "A closed call said where it plays")
    }

    @Test func aPhoneThatKeepsTheCallOnTheEarpieceSaysSo() async throws {
        let center = NotificationCenter(), made = Made(), played = Played()
        let keeper = PhoneCallSoundKeeper(label: "test call sound", changes: .AVAudioEngineConfigurationChange,
                                          routes: Self.routes, center: center)
        try await keeper.open(make: {
            let engine = Engine(center: center, output: .earpiece)
            engine.refusesLoudspeaker = true
            made.add(engine)
            return engine
        }, lost: {}, played: { played.add($0) })
        await Self.settleSaid(keeper)
        let engine = try #require(made.all.first)
        #expect(engine.running && engine.toLoudspeakers == 1)
        #expect(played.all == [.earpiece])
        keeper.close()
    }
}
