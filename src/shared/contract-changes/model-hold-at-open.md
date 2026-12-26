`inf:session:open` adds an optional `checkModelHold` on a new start and an optional `modelHeld` on its `notOpened` answer.
The worker checks its actual bound account at the factory open and answers `modelHeld` without opening a conversation if the account holds the model or is held as spent.
A home sends the check only to a worker that lists this change, and a worker keeps the former open behavior when the home does not ask for the check.
