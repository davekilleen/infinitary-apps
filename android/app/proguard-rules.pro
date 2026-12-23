# JSch makes its ciphers, key exchanges, signatures and its own checks by class name from its settings (JSch.getConfig),
# so R8 keeps every JSch class; the Bouncy Castle classes JSch's bc package uses are plain references R8 follows.
-keep class com.jcraft.jsch.** { *; }
# JSch's optional logging and native helpers, and Bouncy Castle's optional parts, are absent on purpose.
-dontwarn com.jcraft.jsch.**
-dontwarn org.bouncycastle.**

# glance-appwidget brings WorkManager 2.7.1 and Room 2.2.5, whose own rules predate R8's full mode, which keeps a kept
# class's constructor only when a rule names it. Both make these classes by reflection (Class.newInstance), so without
# the constructor the app dies at start creating WorkManager's database, and every one-time work, the widget's
# included, fails to create its input merger. These are the rules Room 2.7 and WorkManager 2.12 ship themselves.
-keep class * extends androidx.room.RoomDatabase { void <init>(); }
-keepclassmembers class * extends androidx.work.InputMerger { void <init>(); }
