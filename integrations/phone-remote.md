---
lang: en-GB
---

# Torflix phone remote

Open **Settings → Phone remote** on the TV or computer running Torflix. Turn on the remote, open the displayed address in your phone browser on the same Wi-Fi and select **Get pairing code** on the player. Enter the six digits on the phone. You can bookmark the address for next time.

The remote shows the current title, artwork and playback controls above the direction pad. Drag the timeline to seek or use the curved arrows to skip ten seconds. Drag the volume slider to set the player level. Tap a direction once to move one place or hold it to keep moving. The headphones and captions buttons open the track choosers on the player. Use the arrows and **OK** to choose a track. The other two corners take you back or open Browse on the player.

Use **Library**, **Films**, **Series** or **Offline** along the bottom to browse on your phone. The magnifying glass filters the titles in that view. Tap a title to play it on the paired player. The phone shows when the player is opening the title and reports if it fails. The mini-player stays at the bottom while you browse. Tap its play button to pause or resume, or tap the title to return to the pad.

Tap the player name at the top to open **Connection**. Each TV or computer has its own address and pairing code.

## Playback status

A successful command response means the player accepted the request. Only `playItem` returns an `operationId`. Use the same paired phone key to poll `GET /api/play-result/{operationId}` while `state` is `opening`. Stop when the player reports `opened`, `failed` or `superseded`. On failure, show the returned message. A superseded request has been replaced by another selection.

Use `GET /api/state` for current playback. It can still show the previous title after a failed selection. When both `nowPlaying.paused` and `nowPlaying.playing` are false, the player may be preparing or buffering. Avoid sending another play/pause toggle while waiting.

Use `nowPlaying.audioTracks` to enable the audio menu. `audioState` distinguishes loading, unknown, missing, unsupported, available and multiple supported tracks. A missing or unsupported track returns HTTP 409 for the audio menu. After HTTP 401, pair again before sending further commands.

## Unified Remote

Copy the supplied `Torflix` folder (or extract it from the ZIP) into the Unified Remote Server custom remotes folder. On Windows this is `%ProgramData%\Unified Remote\Remotes\Custom`. Restart Unified Remote Server through its manager. [Unified Remote installation guide](https://www.unifiedremote.com/tutorials/how-to-install-a-custom-remote)

In the paired Torflix phone page, open **Connection → Other remote apps → Show connection details**. In Unified Remote Server's settings for the Torflix remote, enter the player address and the key following `Bearer` in the authorisation header. The default address works when the server runs on the Torflix PC. For a TV, enter the address shown by Torflix on that TV.

## Android and iOS automations

Under **Connection → Other remote apps**, select an action and reveal the connection details. Each button command uses an HTTP POST to the displayed URL with a header named `Authorization`. Paste the entire displayed `Bearer …` value into that header. The command needs no body.

- **HTTP Shortcuts on Android** can import the cURL command copied from the phone page. [HTTP Shortcuts import guide](https://http-shortcuts.rmy.ch/import-export)
- **Tasker** can send the URL and header with its **HTTP Request** action. [Tasker HTTP Request](https://tasker.joaoapps.com/userguide/en/help/ah_http_request.html)
- **Apple Shortcuts** can send the same POST using **Get Contents of URL**. Give the shortcut a name such as “Pause Torflix” to run it by voice. [Apple Shortcuts guide](https://support.apple.com/en-gb/guide/shortcuts/apd58d46713f/ios)
- **Scriptable for iOS** has a dedicated **Torflix.js** download on the Connection page. Open it in Scriptable and run it once to pair with its own code. Run it to choose a control, or use Scriptable's **Run Script** action in Shortcuts with a text parameter such as `pause`, `forward10` or `volumeUp`. Use `pair` to change player. [Scriptable shortcut parameters](https://scriptable.app/docs/reference/args/)

The remote uses unencrypted HTTP on the local network. A copied key grants the same controls and library access as the paired phone. Keep shortcuts and configured remote profiles containing that key private. **Unpair this phone** revokes the browser key, including any copy used in another app. **Forget all remotes** on the player revokes every key. Turning off the remote closes its listener and keeps the pairings for next time.
