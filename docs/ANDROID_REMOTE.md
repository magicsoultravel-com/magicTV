# magicTV on Android — TV display + phone remote

One web app, two thin native shells, one shared link protocol. This is the
LAN-direct, remote-keys-only MVP agreed beforehand: the phone sends remote
key presses to the TV; there is no browsing on the phone and no internet
relay in this phase.

## Flavors (one Gradle module, two APKs)

| Flavor | APK id | Role | Launcher |
|---|---|---|---|
| `display` | `com.magictv.display` | TV screen (`?role=display`) | Leanback + normal launcher |
| `remote` | `com.magictv.remote` | Phone remote (`?role=remote`) | Normal launcher |

minSdk 30 (Android 11), targetSdk 35. No Play Store — sideload both APKs.

## Build

```bash
scripts/build-apks.sh          # debug APKs for both flavors
# outputs: android/app/build/outputs/apk/{display,remote}/debug/*.apk
```

First build needs JDK 17 and an Android SDK (`platforms;android-35`,
`build-tools;35.0.0`, `platform-tools`). `scripts/build-apks.sh` prints the
exact `sdkmanager` command if the SDK is missing. The web assets
(`index.html`, `js/`, `css/`, `vendor/`, `assets/`) are synced into the APK
at build time by the `syncWebAssets` Gradle task — there is no second copy
of the web app to maintain.

## Run it (on real devices)

1. Install the **display** APK on the Android TV/stick and open it. It
   serves the app on `http://<tv-ip>:8765`, advertises itself over mDNS as
   `_magictv._tcp`, keeps the screen on, and shows a 6-digit pairing PIN
   (bottom-right overlay, bottom bar of the TV screen on first run).
2. Install the **remote** APK on the phone and open it. It discovers the TV
   over mDNS automatically; tap **Pair / change TV**, enter the PIN from
   step 1. The returned token is stored on the phone — pairing is one-time.
3. Press keys on the phone remote (channel up/down, play/stop, mute,
   volume, digits, travel, rotate, power…). The TV reacts and the phone's
   now-playing bar, play/mute glyphs, volume dials and screen strip update
   from the TV's state snapshots.
4. Leaving the home Wi-Fi shows “TV unreachable…” on the phone (by design —
   LAN-only). Coming back home reconnects automatically (mDNS re-scan on
   network change + stored endpoint fallback).

## Link protocol (phone ↔ TV)

Transport is plain HTTP on the TV's embedded server (port 8765) — no
WebSocket dependency. Message semantics live in `js/remoteLinkProtocol.js`
(pure, unit-tested) and `js/remoteLink.js` (dispatch + rendering).

```
POST /pair   {pin:"123456"}                              -> {token}
POST /action {v:1,type:"action",action:"chan-up",slotId?,token-header}
GET  /state?since=<seq>                                  -> {snapshot}  (long-poll, 25s)
```

- `action` values are the app's existing remote-action strings; the TV runs
  them through `RemotePanel.handleRemoteAction` → `MultiView.handleTileAction`,
  exactly like a local press. Only an allowlist (`REMOTE_ACTIONS` +
  `digit-0..9`) is accepted; unknown actions are rejected, never crash.
- Other message types: `focus`, `screen` (enable/disable satellite TV),
  `layout` (grid modes), `volume` (master or per-TV gain).
- Every snapshot carries `seq` (monotonic), `appVersion` (TV APK version,
  shown on the phone as “TV app vX”), `statusSlotId`, per-slot
  `{enabled,key,name,country,label,playing,wantPlaying,muted,volume,preparing,favorite}`,
  `masterVolume`, and `muteAll`.
- Auth: `X-MagicTv-Token` header (the phone JS also accepts `?token=`).
  The PIN is the only secret and expires after 10 minutes / on regenerate.

### JS ↔ native bridge (`window.MagicTvNative`)

- TV: `onActionResult(ok, snapshotJson)` completes the pending `/action`
  response; `onRemoteStateChanged(snapshotJson)` wakes long-poll waiters.
- Phone: `getLinkBaseUrl()` (stored endpoint), `setEndpoint(host, port)`
  (NSD discovery push). JS exposes `window.MagicTvRemoteLink.setEndpoint`,
  `.setAppVersion`, `.handleRemoteMessage`, `.getStateSnapshot`, `.getSeq`.

## Known limitations (MVP scope)

- Same-Wi-Fi only. No internet remote, no account, no push when TV is off.
- Phone cannot browse/search yet — Phase 2 would add a `play` message with a
  `channelKey` (`iptv-org:CNN.us`) that the TV resolves through its existing
  provider; the protocol is versioned (`v:1`) for exactly that extension.
- TV-side D-pad catalog navigation is still minimal (the web app has no
  spatial focus system yet) — use the phone remote or a mouse/air-remote.
- PIN security is LAN-trust level: anyone on the Wi-Fi who sees the PIN can
  pair. Fine for a home setup; do not expose port 8765 beyond the LAN.
- 5-tile mosaic / YouTube-tile performance depends on the TV box WebView;
  verify on the real device (emulator WebViews are not representative).

## Files

- `js/remoteLinkProtocol.js` — pure protocol (allowlist, parsers, snapshots)
- `js/remoteLink.js` — display dispatch + phone transport/rendering
- `css/components/app-roles.css` — `role-display` / `role-remote` gating
- `android/app/src/main/java/com/magictv/app/` — `LinkServer` (HTTP+assets),
  `MainActivity` (flavor roles, PIN overlay, NSD), `NsdDiscovery`,
  `PairingStore`, `NativeBridge`, `WebShellKit`, `LinkHttpService`
  (display foreground service), `BootReceiver` (display boot autostart)
- `test/remoteLinkProtocol.test.mjs`, `test/remoteLinkDispatch.test.mjs`
