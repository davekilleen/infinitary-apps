import CoreText
import Foundation
import Testing
@testable import InfinitaryKit

/// INF-17593's goal: "On an iPhone in Arabic, the app's own Arabic sentences read right to left even when they open with
/// a Latin word such as Infinitary, with their full stop at the left end." iOS gives a text the direction of its first
/// letter, so each line is read as Core Text, which draws the phone's text, lays it out with no direction named.
/// Fixture: the Arabic string files the phone ships, every message of them, filled with names a person's computers,
/// people and versions have.
struct PhoneLineDirectionTests {
    /// Where each character of a line is drawn, from the left.
    private struct Drawn {
        private var places: [Int: CGFloat] = [:]

        init(_ line: String) {
            let words = NSAttributedString(string: line, attributes: [.init(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 16, nil)])
            for run in CTLineGetGlyphRuns(CTLineCreateWithAttributedString(words)) as! [CTRun] {
                let count = CTRunGetGlyphCount(run)
                var points = [CGPoint](repeating: .zero, count: count), indices = [CFIndex](repeating: 0, count: count)
                CTRunGetPositions(run, CFRange(), &points)
                CTRunGetStringIndices(run, CFRange(), &indices)
                for (point, index) in zip(points, indices) { places[index] = point.x }
            }
        }

        /// Whether the line's last character, its full stop, is drawn left of every other.
        func endsAtTheLeft(_ line: String) -> Bool {
            guard let stop = places[line.utf16.count - 1] else { return false }
            return places.values.allSatisfy { $0 >= stop }
        }

        /// Where the characters of `words` are drawn in the line, in the order they are written.
        func places(of words: String, in line: String) -> [CGFloat] {
            let range = (line as NSString).range(of: words)
            return (range.location..<range.location + range.length).compactMap { places[$0] }
        }
    }

    private static func source(_ language: String) throws -> PhoneWords.Source {
        let path = try #require(PhoneWords.Source.phone.strings.path(forResource: language, ofType: "lproj"))
        return PhoneWords.Source(strings: try #require(Bundle(path: path)), language: language)
    }

    /// Every blank filled alike with an English name, an Arabic one and a version, then the first two in turn.
    private static let fillings: [[String]] = [["MacBook Pro"], ["سارة"], ["0.8.21-alpha.257"], ["MacBook Pro", "سارة"], ["سارة", "MacBook Pro"]]

    /// The counts that pick each of Arabic's six plural forms.
    private static let counts = [0, 1, 2, 3, 11, 100]

    private static func arabic(_ words: String) -> Bool { words.range(of: "\\p{Arabic}", options: .regularExpression) != nil }

    /// Every message of the catalog in `language`, worded with each filling and count.
    private static func eachLine(_ language: String, _ read: (_ name: String, _ plain: String, _ worded: String) -> Void) throws {
        let source = try source(language), locale = Locale(identifier: language)
        for (name, blanks) in PhoneWords.fills.sorted(by: { $0.key < $1.key }) {
            let message = source.strings.localizedString(forKey: name, value: nil, table: nil)
            for filling in blanks.isEmpty ? [[""]] : fillings {
                for count in PhoneWords.counts[name] == nil ? [0] : counts {
                    let fills = blanks.enumerated().map { at, blank -> CVarArg in
                        if blank == PhoneWords.counts[name] { count } else { filling[at % filling.count] }
                    }
                    read("\(name) \(filling) \(count)", String(format: message, locale: locale, arguments: fills),
                         PhoneWords.format(name, fills, locale: locale, from: source))
                }
            }
        }
    }

    @Test func everyArabicLineReadsRightToLeft() throws {
        var read = 0, turned: [String] = []
        try Self.eachLine("ar") { name, plain, worded in
            guard Self.arabic(plain) else {
                if worded != plain { turned.append("\(name) holds no Arabic and was changed: \(worded)") }
                return
            }
            read += 1
            // A line with no full stop of its own is read with one, since where it falls shows the line's direction.
            let line = worded.hasSuffix(".") ? worded : worded + "."
            if !Drawn(line).endsAtTheLeft(line) { turned.append("\(name): \(line)") }
        }
        #expect(read > 20_000)
        #expect(turned.isEmpty, "\(turned.count) of \(read) lines: \(turned.prefix(5).joined(separator: "\n"))")
    }

    /// A language that reads left to right keeps its line whatever a person's names are written in.
    @Test func anEnglishLineStaysAsItIsAroundAnArabicName() throws {
        var changed: [String] = []
        try Self.eachLine("en") { name, plain, worded in if worded != plain { changed.append(name) } }
        #expect(changed.isEmpty, "\(changed.prefix(5))")
    }

    /// A computer's name that holds a number and a hyphen keeps its order where it opens the line, as in the row that
    /// says which computer Settings is about.
    @Test func aComputersNameKeepsItsOrderWhereItOpensAnArabicLine() throws {
        let name = "16-inch MacBook Pro"
        let line = PhoneWords.format("phoneSettingsComputerSummary", [name, "متصل"], locale: Locale(identifier: "ar"), from: try Self.source("ar"))
        let places = Drawn(line).places(of: name, in: line)
        #expect(places.count == name.count)
        #expect(places == places.sorted(), "\(line)")
    }
}
