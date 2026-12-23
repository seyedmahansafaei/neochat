# NeoChat for Android

An app around the NeoChat web client: it asks for a server address, loads that server's client in a
WebView, and adds what a browser tab cannot do. Because the client comes from the server, one app
works with every NeoChat server and never lags behind its version.

| File                        | Purpose                                                                  |
| --------------------------- | ------------------------------------------------------------------------ |
| `ServerActivity.kt`         | server address; asks before trusting a self-made certificate             |
| `MainActivity.kt`           | the page: permissions, file picker, back key, links, full screen         |
| `PushService.kt`            | connection to `/api/push/stream` (`server/apppush.go`) for notifications |
| `Notifier.kt`               | message and ringing-call notifications                                   |
| `Files.kt`                  | saves to Downloads                                                       |
| `Net.kt`                    | address parsing, certificate pinning                                     |
| `src/main/assets/bridge.js` | runs in the page: connects the client to the classes above               |

## Notifications

There is no Firebase: the app keeps one light connection to the server, so notifications also work
while international internet is cut. The price is a permanent, minimized "Connection" notification
and, on some phones, allowing the app to run in the background.

A server without `/api/push/stream` still works: the page itself then stays connected in the
background, and the person looks online for as long as Android lets it live.

## Building

JDK 17+ and the Android SDK (platform 36):

```bash
./gradlew :app:testDebugUnitTest :app:assembleDebug
```

A release build is signed when `android/signing.properties` exists (`storeFile`, `storePassword`,
`keyAlias`, `keyPassword`). Keep the key safe and out of git: updates must be signed with the same one.

## Before publishing

- Settle `applicationId` with the project owner; Google Play never lets it change.
- Google Play asks for a declaration for the `specialUse` foreground service and for the battery
  optimization permission.
