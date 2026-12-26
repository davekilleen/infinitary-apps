import Testing
@testable import InfinitaryKit

/// The TestFlight app "gets the phone hot really quickly" with no animation on screen: every update from the computer woke
/// every panel page nobody saw. A page out of sight is handed nothing then, and once it shows it has missed nothing
/// (docs/ios.md, "Panels"). Android's `PhonePanelHoldTest` runs the same cases.
struct PhonePanelHoldTests {
    private enum Event: CaseIterable { case hide, decide, say, show, push, reload, lose, reach, turn }

    /// A panel's page and the computer it follows, each change there counted, driven as the panels model drives a page.
    private struct Phone {
        let acts: Bool
        var hold = PhonePanelHold()
        var sight = PhonePanelStops.Sight.inView
        var said = false
        var inReach = true
        var computer = 0
        var page = 0
        /// The computer came back in reach and no turn or change of sight has come since.
        var owed = false
        var wrong: String?

        var hears: Bool { PhonePanelHold.hears(sight, said: said) }

        mutating func catchUp() {
            owed = false
            switch hold.take(hears: hears, acts: acts, inReach: inReach) {
            case .nothing: break
            case .reread:
                if !inReach { wrong = "read again out of reach" }
                page = computer
            case .pushes(let pushes): pushes.forEach { hear($0) }
            }
        }

        mutating func hear(_ push: PhonePanelPush) {
            guard case .number(let change) = push.payload else { return }
            if Int(change) == page + 1 { page += 1 } else if !owed { wrong = "heard change \(Int(change)) after \(page)" }
        }

        /// Whether the event could happen; false leaves the phone as it was.
        mutating func take(_ event: Event) -> Bool {
            let before = page
            switch event {
            case .hide, .decide, .show:
                let next: PhonePanelStops.Sight = event == .hide ? .hidden : event == .decide ? .deciding : .inView
                guard next != sight, acts || next != .deciding else { return false }
                sight = next
                catchUp()
            case .say:
                guard acts, !said, sight != .hidden else { return false }
                said = true
            case .push:
                guard inReach else { return false }
                computer += 1
                let push = PhonePanelPush(channel: "inf:tasks", payload: .number(Double(computer)))
                if hears { hear(push) } else { hold.miss([push], keep: acts) }
            case .reload:
                guard inReach else { return false }
                computer += 1
                hold.missReload()
                if hears { catchUp() }
            case .lose, .reach:
                guard inReach != (event == .reach) else { return false }
                inReach = event == .reach
                owed = inReach
            case .turn: catchUp()
            }
            // Seen, or running for its own code to say whether it shows: every other page is one nobody sees.
            let live = sight == .inView || sight == .deciding && !said
            if live, inReach, !owed, page != computer { wrong = "shows \(page) of \(computer) changes" }
            if acts, event == .turn, inReach, page != computer { wrong = "out of sight past its turn with \(page) of \(computer) changes" }
            if !live, !acts, page != before { wrong = "woken out of sight" }
            if !live, event == .push, page != before { wrong = "woken out of sight by an update" }
            return true
        }
    }

    @Test(arguments: [false, true]) func aPanelThatShowsHasMissedNothingInAnyOrderOfUpToSevenEvents(acts: Bool) {
        var orders = 0
        var wrong: [String] = []
        func go(_ phone: Phone, _ past: [Event]) {
            guard past.count < 7, wrong.count < 5 else { return }
            for event in Event.allCases {
                var next = phone
                guard next.take(event) else { continue }
                orders += 1
                if let why = next.wrong { wrong.append("\(past + [event]): \(why)"); continue }
                go(next, past + [event])
            }
        }
        go(Phone(acts: acts), [])
        #expect(wrong.isEmpty, "\(wrong.joined(separator: "\n"))")
        #expect(orders > 20_000, "The walk stopped short, after \(orders) orders")
    }
}
