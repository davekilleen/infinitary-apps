# Arabic lines on the iPhone

iOS gives each text the direction of its first letter.
That keeps an English message a person wrote reading left to right in the Arabic app, and would turn around an Arabic line of the app's own that opens with a Latin word, such as Infinitary's name.
So in a language read right to left the phone leads such a line of its own with a right-to-left mark (U+200F):

- `PhoneWords.format` leads the lines of its string files.
  It puts the mark in front of the message before its blanks are filled, since `String(format:)` sets a name apart (U+2068 to U+2069) only where the line so far reads right to left.
  A name that is not set apart loses its order when it holds a number and a hyphen, such as 16-inch MacBook Pro.
- `ledRightToLeft` leads the lines of the iPhone's Settings script (`docs/ios.md`, "Settings pages in the computer's words").
  It sets no name apart, and Android's build of the script leaves it out, because Compose lays a line out in the app's own direction.

A line with no right-to-left letter takes no mark, and neither does one the phone joins from several texts in Swift.
`PhoneLineDirectionTests` reads where Core Text draws every Arabic message, filled with names of both directions.
