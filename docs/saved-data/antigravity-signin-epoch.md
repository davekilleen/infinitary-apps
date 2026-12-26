# Antigravity sign-in epoch file

Each Antigravity account folder under `accounts/google-antigravity/<accountId>/` may hold an optional `antigravity-signin-epoch.json` file (mode `0600`) written by `AntigravityHome`.
It stores only `switchedAt` (the last detected Google account switch timestamp) and `activeResets` (each active weekly quota window's `resetsAt` and `utilization`), never credentials or account names.
An older build ignores the file.
A newer build without the file starts with no prior reset baseline and writes it on the next active allowance reading or fresh sign-in.
Removing the account deletes its folder, and `saveEpochState` skips any account no longer in the vault.
