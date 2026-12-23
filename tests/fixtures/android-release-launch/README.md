# Android release launch readings

Each file comes from the `android-release-bundle-launch` artifact of an `android.yml` run whose `release-launch` job ran `scripts/android-release-launch.ts` on the API 36 `compact` emulator (docs/android-build.md, "The release launch check").

- `fixed-reading.json`: run [50605005028](https://github.com/infinitary-labs/infinitary-apps/actions/runs/50605005028), artifact `17357642574`, with both keep rules in `android/app/proguard-rules.pro`; the walk showed every step and WorkManager's diagnostics work passed.
- `no-keep-rules-reading.json`: run [50605007590](https://github.com/infinitary-labs/infinitary-apps/actions/runs/50605007590), artifact `17357174995`, from a short-lived branch without either keep rule; the app died at its start as build 15 did.
- `room-rule-only-reading.json`: run [50605010827](https://github.com/infinitary-labs/infinitary-apps/actions/runs/50605010827), artifact `17357334693`, from a short-lived branch keeping only Room's rule; every screen showed and the diagnostics work could not make its input merger.
- `home.xml` and `next-card.xml`: unchanged `step-3.xml` and `step-4.xml` of the first run, the window on Home and after the card pager's next chevron.

Each `reading.json` is unchanged except its `events` buffer, cut to the lines that name `com.getinfinitary.app`, the only lines the check reads there.
