# Torflix

<p align="center">
  <img src="https://img.shields.io/badge/status-experimental%20prototype-orange?style=for-the-badge" alt="Status: experimental prototype">
</p>

> [!CAUTION]
> **Torflix is an experimental prototype. It is not a finished product or a streaming service.**
> It is a new way for people to stream media, built to explore new ways to potentially monetize
> creators, actors and influencers in the near future. It is in no way intended to be anything
> other than that. It is experimental and should be treated as such: it can change, break or
> stop at any time. Read the [disclaimer](#disclaimer-read-this-first) before you install or
> use it.

**Torflix is a cross-platform torrent streaming app, growing toward support for all platforms.**
Browse what the swarm is watching, choose a film or episode, and press Play. A streaming-service
front for torrents: rows of the most seeded films and series on the public index, with posters
and information, a page for every title with its seasons, episodes and Resume, and playback
suited to your device. The whole torrent engine runs locally on the device you watch on: no
separate server, no account, no keys.

## Disclaimer: read this first

This applies to every edition of Torflix (desktop, Android TV and Google TV, Raspberry Pi, and
Torflix in a browser), wherever you got it, and to the online services it uses.

- **A prototype and nothing more.** Torflix is a prototype of a new way for people to stream
  media. It exists to explore new ways to potentially monetize creators, actors and
  influencers in the near future, and it is in no way intended to be anything other than that.
  It is not a commercial streaming service, and it is not meant for watching films or series
  you have no right to.
- **Experimental, and to be treated as such.** Features, settings, defaults and the online
  services behind them (such as the metadata service and Torflix Social) can change, break,
  lose what they keep, or be removed at any time, without notice. Nothing is guaranteed to keep
  working and no support is promised. Do not rely on it for anything that matters.
- **No monetization exists yet.** Nothing in Torflix is sold today, and no creator, actor or
  influencer is paid through it. Monetization is what this prototype explores for the future,
  not something it does.
- **No one shown in it is involved.** Titles, names, faces, posters, descriptions and cast lists
  come from public sources (Wikipedia, Wikidata and TVmaze) and from public torrent indexes.
  Seeing a person or a title in Torflix does not mean they take part in it, are paid by it, or
  endorse it. Torflix is not affiliated with or endorsed by any studio, distributor, streaming
  service, torrent index or data source, and their names and marks belong to their owners.
- **Torflix hosts no media.** It hosts, indexes and distributes no media. It is a BitTorrent
  client with a TV-style front end: Browse and Search ask public torrent indexes (Knaben and
  The Pirate Bay) what is listed and how many people share it, posters and descriptions come
  from Wikipedia, Wikidata and TVmaze, and what plays is the torrent you choose. Torflix does
  not control, check or vouch for what those indexes list: a torrent can be mislabeled, fake,
  unsuitable for some viewers, or harmful.
- **You are responsible for what you download and watch.** Stream only what you have the right
  to. What is allowed differs from country to country; check the law where you live. Nothing
  here is legal advice.
- **Streaming a torrent means sharing it.** While a video plays, Torflix uploads it to other
  peers, and everyone in the swarm can see your IP address: Torflix has no VPN, proxy or
  anonymity mode. On a computer it keeps sharing a video after you watched it, until it has
  uploaded twice what it downloaded (Settings → Bandwidth and seeding). On a computer, and on
  an Android TV unless Torflix came from an app store, it also becomes a bridge once, with a
  notice: it downloads and shares torrents other people chose (Settings → Bridge turns it off).
  [How it streams](#how-it-streams) explains both.
- **No warranty; use at your own risk.** Torflix is provided "as is", without warranty of any
  kind, under the [MIT](LICENSE-MIT) or [Apache 2.0](LICENSE-APACHE) license, and as those
  licenses say, its authors are not liable for anything that comes of using it. The desktop
  installers are not code-signed or notarized.

[Can artists get paid for torrents?](https://garrettstimpson.ca/posts/2026/12/10/can-artists-get-paid-for-torrents/)

<p align="center">
  <a href="https://github.com/gary23w/torflix/releases/latest"><img src="https://img.shields.io/github/v/release/gary23w/torflix?label=Download%20Torflix&color=e50914&style=for-the-badge" alt="Download Torflix"></a>
  <br>
  <sub>Windows, macOS, Linux, Android TV, Google TV and Raspberry Pi. <a href="#platforms">Choose your platform</a>.</sub>
  <br>
  <sub><b>Experimental prototype:</b> read the <a href="#disclaimer-read-this-first">disclaimer</a> before you download.</sub>
</p>

## Platforms

Torflix currently supports Windows, macOS, Linux, Android TV, Google TV and the Raspberry Pi. The goal is to bring
Torflix to all platforms, with the same browsing, search and streaming experience adapted to
each device's controls and player. Support for additional platforms is still ahead.

| Platform | Current app | Installation |
| --- | --- | --- |
| Windows | Desktop app for x64 and arm64 | [Install on a computer](#install-it-on-a-computer) |
| macOS | Desktop app for Apple silicon and Intel; macOS 13 or newer | [Install on a computer](#install-it-on-a-computer) |
| Linux | Desktop app for x64 and arm64 | [Install on a computer](#install-it-on-a-computer) |
| Android TV / Google TV | TV app for Android 7.0 or newer, including Android TV boxes | [Install on a TV](#install-it-on-a-tv) |
| Raspberry Pi | TV app for a Pi 2 or newer without a desktop (such as RetroPie), 32-bit | [Raspberry Pi](#raspberry-pi) |
| Apple TV | No app of its own: VLC plays from Torflix on a computer or TV box on the same network | [Share to TVs](#share-to-tvs) |

Both the desktop and TV apps share the same torrent engine, Browse, title pages, search and
resume features. Desktop playback uses mouse and keyboard controls; the TV app uses a remote
and a native player.

## Android TV and Google TV

### The TV experience

- **Browse.** A hero and rows of posters, the way a streaming service lays them out:
  *Continue watching*, *Top films on the swarm* and *Top series on the swarm* (the first ten
  ranked), *New films of this year*, *Series of this year*, *Films in 4K*, *Complete seasons*,
  *Streaming today* and *On TV tonight*. "Top" means what people are sharing right now: every
  torrent's release name is parsed, torrents of the same title are grouped, and titles are
  ranked by their seeders.
- **A page for every title.** Its backdrop and poster, overview, genres, running time, ratings,
  director and cast; for a series, its seasons and episodes, each marked with what the swarm has
  of it and how far it was watched; every copy on the swarm; and more like it. **Resume** (or the
  next episode) and **Play from start** when it was watched before.
- **Play starts a stream.** The player opens as soon as you press Play and buffers the selected
  file. A copy that sends nothing for 20 seconds gives way to the next copy of the same film or episode.
- **The TV's own player** (Media3 ExoPlayer), which handles Matroska and HEVC on the TV's
  hardware decoder, with subtitles from the torrent. **Dolby Digital, Dolby Digital Plus, TrueHD
  and DTS sound** plays even on boxes that give apps no decoder for it: FFmpeg's audio decoders
  are built into the app.
- **Made for the remote.** The chosen card grows white-framed and its row slides to bring it to
  the front; each row and set of buttons is entered where it was left (the hero and a title page
  at Play); Up at the top shows the whole page from its top; every move answers within about a
  tenth of a second. OK presses, Back goes back, and on the first page Back asks once before
  leaving, since leaving stops the engine.
- **Search** public torrent indexes at once, straight from the box, with one Best pick ranked
  for watching.
- **Updates itself** from this repository's releases (below).

### Install it on a TV

You need a TV or TV box with Android 7.0 or newer (Android TV, Google TV, or a plain Android
box). Download the APK for its processor family from the
[latest release](https://github.com/gary23w/torflix/releases/latest):

| File | For |
| --- | --- |
| `torflix-<version>-armeabi-v7a.apk` | most TV boxes and sticks (32-bit ARM; many 64-bit chips run 32-bit Android) |
| `torflix-<version>-arm64-v8a.apk` | TVs and boxes running 64-bit ARM Android |
| `torflix-<version>-x86_64.apk` | the Android TV emulator |

`adb shell getprop ro.product.cpu.abi` names the TV's processor family. An APK for the wrong
one does not install.

**On the TV itself**, with a downloader app from the TV's app store (for example *Downloader*):
open `github.com/gary23w/torflix/releases/latest`, pick the APK, and install it. Android first
asks to allow that app to install apps.

**From a computer**, with [adb](https://developer.android.com/tools/adb): turn on Developer
options on the TV (Settings → Device Preferences → About, press Build seven times), turn on USB
or network debugging, then:

```bash
adb connect <tv-address>:5555
```

```bash
adb install -r torflix-<version>-armeabi-v7a.apk
```

Torflix appears with the TV's apps. The APKs are signed by this project, not by Google Play, so
Play Protect may ask you to confirm an app from an unknown developer.

**Updates.** Torflix checks this repository’s latest stable release at startup. Settings → About
can also check manually and show the release notes. Android offers an APK only when it matches
the application and the device’s processor, and checks its digest before handing it to Android.
The desktop app offers a compatible verified installer when the release supplies one.
Packages are also available from the release page.

## Desktop: Windows, macOS and Linux

The same app runs on the desktop (Electron), with a mouse-and-keyboard player: keyboard
controls, a seek bar that shows what is downloaded, a live piece map (D), subtitles from the
torrent or a file, and the same Browse, title pages and search.

### Install it on a computer

Desktop builds support Windows, macOS 13 or newer, and Linux, each for x64 and arm64.
Download the available packages from the [latest release](https://github.com/gary23w/torflix/releases/latest).

**Windows**: run the installer:
`Torflix-Setup-<version>.exe` (x64) or `Torflix-Setup-<version>-arm64.exe`. It is not
code-signed, so SmartScreen asks first: More info → Run anyway.

**macOS**: open the `.dmg` (`mac-arm64` for Apple silicon, `mac-x64` for Intel) and drag Torflix to
Applications. Torflix is not notarized by Apple, so macOS blocks its first start: open System
Settings → Privacy & Security and click Open Anyway.

**Linux**: the `.deb` for Debian and Ubuntu, the `.rpm` for Fedora and openSUSE, or the
`.AppImage` for anything else (`amd64`/`x86_64` or `arm64`/`aarch64`):

```bash
sudo apt install ./Torflix-<version>-linux-amd64.deb
```

```bash
sudo dnf install ./Torflix-<version>-linux-x86_64.rpm
```

`SHA256SUMS` in each release lists every file's checksum.

### Run it from source

```bash
npm install
```

```bash
npm start
```

You need Node.js 22 or newer.

| Command              | What it does                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `npm test`           | Unit tests: release-name parsing, title grouping, ranking, subtitles, queue, audio tracks, piece priorities, resume data, Play rules, other copies, title data, cache limits. |
| `npm run smoke`      | Starts the real app, loads Browse, runs a search, streams and plays an open torrent, and writes screenshots to `smoke/`. Uses its own temporary data folder. |
| `npm run dist`       | Builds installers with electron-builder (NSIS on Windows, DMG on macOS, AppImage/deb on Linux). |
| `npm run dist:desktop` | Builds this machine's release packages, as CI does: installer and zip on Windows, DMG and zip on macOS, AppImage, deb and rpm on Linux. |
| `node tools/make-icon.mjs` | Redraws the app icon (PNG, ICO, ICNS) from code.                                         |

Pass `--dev` (or set `TORRENTPLAYER_DEV=1`) for the developer tools (F12) and engine logging.

On the desktop, Dolby and DTS sound needs [FFmpeg](https://ffmpeg.org): Torflix probes each
video's audio tracks, picks the one in your language, and plays it converted to AAC alongside
the video, in sync; the picture is untouched. Without FFmpeg the player says why there is no
sound. FFmpeg is never downloaded by Torflix: it is found on `PATH`, where winget links it, or in
a folder chosen in Settings → Advanced (`winget install Gyan.FFmpeg` on Windows,
`brew install ffmpeg` on macOS, your package manager on Linux).

## Raspberry Pi

A Raspberry Pi that runs without a desktop, such as a RetroPie, gets a TV app of its own: Browse,
title pages, seasons and episodes, search, Continue watching and Settings on the TV, with a
keyboard or a controller, and playback through the Pi's hardware video decoder (omxplayer). It
brings its own 32-bit Node.js, built on the musl C library, so it runs even on Raspbian Jessie,
whose C library is too old for any current Node.js. Tested on a Raspberry Pi 3 Model B with
RetroPie 4.1.

Download `Torflix-<version>-raspberry-pi.tar.gz` from the
[latest release](https://github.com/gary23w/torflix/releases/latest) onto the Pi, then:

```bash
tar -xzf Torflix-*-raspberry-pi.tar.gz && Torflix-*-raspberry-pi/install.sh
```

Torflix then appears under RetroPie's Ports. [pi/README.md](pi/README.md) has its controls and
what a Pi 3 can play. To build it (on Linux x64 or arm64):

```bash
bash tools/pi/build-runtime.sh && node tools/pi/build.mjs
```

## Share to TVs

An Apple TV (or any TV or box with a UPnP/DLNA player) can play from Torflix running on a
computer or an Android TV box on the same network. Turn on **Settings → Share to TVs**, then on
the Apple TV install [VLC](https://apps.apple.com/app/vlc-media-player/id650377962) (free and
open source), open its Local Network tab, and choose “Torflix on” followed by the computer's or
box's name. It lists:

- Continue watching, Recently played, and Playing now (what Torflix is playing at the moment).
- The Browse rows: films play directly; a series opens to its seasons and episodes (from
  TVmaze), and an episode finds its copy the way a title page does.

Choosing a video starts it on the device sharing it, which downloads it while the TV plays, one
video at a time: playing on the TV replaces what plays in Torflix, and the other way round. A
video no player has read from for ten minutes stops. VLC plays every format and sound track
itself (MKV, HEVC, Dolby, DTS) and seeks within the video; it starts from the beginning, since
Torflix's resume positions do not carry over, and subtitle files beside a video in its torrent
are not offered yet (subtitles inside the video file are).

The device sharing has to stay on: on an Android TV box, Torflix keeps sharing while it runs,
including after Home, and stops when you leave it with Back. Only devices on the same network
can reach it (it answers UPnP searches on UDP 1900 and serves on TCP 8327), and nothing is
shared beyond that network. The first time, a computer may ask whether Torflix may accept
connections; allow it for the network the TV is on.

## Everything it does

- **Browse** (the start page, Ctrl+B on the desktop). The rows above come from a few broad
  searches of the public index. Posters, overviews, ratings, genres and cast fill in from
  Wikipedia and Wikidata (films) and TVmaze (series). Rows are cached for 30 minutes and title
  information for a week (half a day for a series still airing).
- **Title pages.** Open a card to see copies and episodes. Play starts a stream. To buffer a
  preview while browsing, turn on **Buffer a preview when opening a title** in Settings → Playback.
- **Search** public torrent indexes straight from your device, with no Torflix server in
  between: Knaben (`api.knaben.org`, one API over many trackers' listings) and The Pirate Bay
  (`apibay.org`). Results stream in per index, merged and ranked by relevance and a watch
  score (seeders, resolution,
  source, HDR, playability, a fake-4K size check), with one Best pick and its reason. Rows show
  a poster looked up from the release name. Two switches in Settings → Search, both off by
  default, fetch more from the swarm: preloading the best pick, so Play starts at once and its
  row shows a frame of the video, and fetching details and pictures from the results on screen
  ("details ready", a picture from inside the torrent). Filters: resolution, plays-in-built-in-player,
  seeders, video/audio, indexer, sort, title. Rows hold still under the pointer; a per-indexer
  list shows who answered; recent searches are one click away; the box accepts magnet links.
- **Open** a magnet link, a link to a `.torrent` file, or a `.torrent` file (drop it on the
  window or pass it on the command line).
- **Player.** On the desktop: Space/K, ←/→ 5 s, J/L 10 s, ↑/↓ volume, F, M, C captions, D debug
  overlay with a live piece map, 0–9, `<` `>` speed; a status line (rates, peers, seconds
  buffered ahead, percent, ETA); subtitles drawn above the controls while they show; a
  now-playing view for audio. On a TV, the TV's own player shows the peers and speed while a
  video starts or buffers.
- **Streaming and downloads.** Play streams the selected file. Adding something to the playback
  queue schedules it to play. On a series page, select a season poster to play or download an
  episode, or choose **Download season**. **Whole series** downloads aired episodes across
  the regular seasons. Specials can be selected separately. Follow transfers in Downloads
  and play finished copies from Library → Ready offline.
- **Share to TVs** (off until turned on): a UPnP/DLNA media server, so VLC on an Apple TV plays
  from Torflix (see [Share to TVs](#share-to-tvs)).
- **Library** keeps the playback queue, local episode history, resume positions, time spent
  watching and the last playback date. Rewatching adds to the time recorded for that file.
  **Files** shows previews and torrent details. **Settings** has controls for playback, storage
  and cache limits, bandwidth and seeding, search, Browse, network and the debug overlay.

## How it streams

The player reads from a loopback server as pieces arrive. It fetches the container headers
and buffers around the current read position. Seeking moves that buffer. Streamed pieces use
the Torflix disk cache and can be reused when seeking, resuming or choosing Download later.
Settings → Storage shows the cache folder and cleanup controls. Torflix checks cached pieces
before offering an explicitly saved file for offline playback.

The player downloads around the current playback position and can upload pieces while it plays.
Choose Download to save a file for offline playback. Title previews, search preloading and
fetching details from result swarms are off until turned on in Settings.

On a computer, Torflix keeps sharing a video after it was watched, while Torflix runs, until it
has uploaded twice what it downloaded ("Keep sharing after watching" and "Stop at ratio" in
Settings → Bandwidth and seeding). That is what Torflix in a browser tab plays from: a tab
reaches peers over WebRTC only, and a computer running Torflix is such a peer. An installation
from before version 0.33.1 that had it off is switched on once when it updates, and says so at
that start; turned off after that, it stays off. On a TV or a Raspberry Pi it is off unless
turned on: with it off, a torrent disconnects when nothing plays it any more.

A computer running Torflix is also a bridge ("Fetch for people watching in a browser" in
Settings → Bridge). A tab that finds nobody with a torrent asks the bridges it meets on the
WebSocket trackers; a bridge that accepts joins the torrent's ordinary swarm, downloads the
video and is, to the tab, a WebRTC peer that has it. No server carries the video. A bridge
serves members of Torflix Social only and checks that itself: the ask carries a pass the service
signed (good for a day, none for a banned member) and is signed with the key the pass names
(`src/shared/social/pass.js`). It refuses torrents on the blocklist the service signs, and keeps
to its owner's allowances: 20 GB a day for everyone, 4 GB a day for one member, three torrents
at once, 20 GB of disk for what it fetched (the one unused longest is deleted first). What it
fetched it keeps sharing, so the next tab finds it. The bridge is switched on once, on a
computer, with a notice saying so; its owner's connection downloads and uploads what other
people chose, and the switch turns that off.

A bridge can be reached two more ways, and in both the connection the tab asks on then becomes
its connection to the torrent: the bridge copies it to and from its own engine's listening port
(`src/main/pipes.js`), so the engine sees one more TCP peer.

- Over QUIC ("Also listen over QUIC", a computer only). The bridge listens for WebTransport on
  a UDP port (46881 unless changed) with a certificate it makes for itself and renews every few
  days (`src/main/cert.js`, `src/main/quic.js`). It asks the router to let that port through
  (UPnP or NAT-PMP), and only while the router does, tells Torflix Social its port and the
  certificate's hash. The service lists it under the address the request came from and gives
  members a few such bridges; a tab connects to them directly by that hash, with no tracker and
  no WebRTC signalling in between, and asks those first. The listener is a native module
  (`@fails-components/webtransport`); a build without it has no QUIC and is otherwise the same.
- On Android TV. The TV's engine has no WebRTC, but the app's WebView does: the page waits in
  the bridge swarm, brings each ask to the engine, and copies the tab's connection to it
  (`src/android/tv-bridge.js`, `src/android/pipe-server.js`). On a TV the bridge is switched on
  once, with the same notice as on a computer (Settings → Bridge switches it off; a store's
  edition leaves it off until its owner switches it on), and its allowances start smaller: 5 GB a day,
  2 GB for one member, 2 GB of disk. While the TV's own player covers the page, Android slows
  the page down, and new asks are answered late.

A Raspberry Pi is not a bridge.

Seeder counts on the index can be stale, so a copy is judged by what arrives. If a torrent sends
nothing within 20 seconds of Play (no peer sends its details, or no data before the first
frame), the next copy of the same film or episode that Browse or a search found plays instead,
and a toast offers to go back. Up to three copies are tried; it can be turned off in Settings →
Playback.

## What it talks to

Torflix has no telemetry. Its traffic is:

- BitTorrent traffic for what you play, for the title page you are on (getting its first choice
  ready), and for what you preload, prefetch or keep sharing with those switches turned on.
- The torrent indexes, for your searches, the Browse rows and a title page's copies. Knaben
  and The Pirate Bay are on by default. The RarBg, KickassTorrents and Knaben's 1337x feed
  can be enabled in Settings → Search.
- The Torflix metadata service (`torflix-meta.vercel.app`, the code in `meta/`), for posters
  and information about titles, with a title's kind, name and year as the only things sent. It
  asks Wikipedia, Wikidata and TVmaze, and Vercel's CDN keeps each answer for every user; it
  keeps nothing of its own (Vercel's platform keeps its usual request logs). With it off
  (Settings → Browse), or when it cannot be reached, Torflix asks those sources itself, paced.
  Every request names Torflix and its repository in its User-Agent.
- Poster images load from `static.tvmaze.com` and `*.wikimedia.org`; those two are the only
  hosts the window may load from besides itself and the loopback stream server. Information
  can be turned off in Settings → Browse.
- Wide artwork can come from MetaHub using the title’s IMDb ID. Settings → Browse controls
  artwork lookups.
- On Android TV, this repository's latest release on GitHub, once per start, for updates.
- On the desktop, Torflix checks the latest GitHub release for notes and updates at startup and
  once a day while its window is visible. If you choose to download an update it also contacts GitHub.
- With Share to TVs on, the players on the local network: it answers their searches (SSDP,
  UDP 1900) and serves its folders and videos to them on port 8327, to their addresses only.
- With the phone remote on, paired remotes on the local network can see playback and library
  details and control the app.
- With Continue watching sync paired, two Torflix devices on the local network exchange
  encrypted watch progress and episode details while both apps are open.

FFmpeg, when used on the desktop, runs locally and reads only from the loopback stream server.

## Building the Android TV app

The same engine and pages run on Android TV. The app (`android/`) starts Node.js as a child
process with the backend (`src/android/backend.js`), which runs the desktop's services and serves
the pages and their commands to a full-screen WebView over a loopback bridge, behind a per-run
token. Videos play in a native Media3 ExoPlayer activity, opened the moment Play is pressed.
Peers are TCP only (no uTP or WebRTC).

Building it takes three steps. Node.js for Android is built once from the official source in
WSL (Ubuntu), with Node's own `android-configure`; it takes about an hour per processor family:

```bash
wsl -u root -- apt-get install -y python3 g++ g++-multilib make unzip curl xz-utils file
```

```bash
wsl -- bash tools/android/build-node.sh
```

FFmpeg's audio decoders are built the same way, a few minutes per processor family:

```bash
wsl -- bash tools/android/build-ffmpeg.sh
```

Then the backend and pages are bundled into the app's assets, and the APKs are built (JDK 17):

```bash
npm run android:build
```

```bash
cd android && ./gradlew assembleDebug
```

There is one APK per processor family in `android/app/build/outputs/apk/debug/`, installed as
above.

## Releases

A release holds both the APKs, named `torflix-<version>-<abi>.apk`, and the desktop installers,
under the tag `v<version>`. The APKs have to be on the release GitHub calls latest, since that is
the one every TV asks for. Raise the version in `package.json`, then build the APKs into
`dist/android/` and publish them (needs the GitHub CLI, `gh`):

```bash
npm run android:release -- --publish
```

Without `--publish` it only builds them. Then add the desktop packages to the same release: the
*Desktop distribution builds* workflow builds Windows, macOS and Linux on x64 and arm64
runners, installs and starts each package, and uploads them. It never replaces a file the
release already has, unless its *replace* input names it.

```bash
gh workflow run desktop-distribution.yml
```

Releases are signed with the same key as the test builds (`~/.android/debug.keystore` on the
machine that builds them): a TV takes an update only from the key its Torflix was installed
with, so keep that file. To try an update without publishing anything, build an older version
that reads a feed on the TV's own loopback, and serve that feed through `adb reverse`; the two
Gradle properties for this are explained in `android/app/build.gradle.kts`.

The APK carries FFmpeg's `ac3`, `eac3`, `dca`, `truehd` and `mlp` decoders, built without any of
FFmpeg's GPL or nonfree parts, so under the LGPL 2.1 or later, and Media3's FFmpeg extension
(Apache 2.0). `build-ffmpeg.sh` fetches the exact sources it builds (FFmpeg 6.0.1, Media3 1.11.1)
and checks them.

## The metadata service

`meta/` is a Vercel project (`torflix-meta`) that answers title information from the same code
the app runs (`src/shared/meta`): one address per title, however a release spells it, so its
CDN keeps one answer per title for every Torflix user.

| Address | Answer |
| --- | --- |
| `/v1/movie/<slug>[/<year>]` | a film: its Wikipedia article (overview, poster) and Wikidata facts |
| `/v1/tv/<slug>[/<year>]` | a series from TVmaze, by exact name: seasons, cast, artwork |
| `/v1/tvmaze/<id>/episodes` | a series' episodes |
| `/v1/wd/<Q-id>` | a film by its Wikidata item |

A slug is the title in lower case with punctuation as dashes (`dune-part-two`). Films are kept a
week, running series half a day, misses a day; a source that is down or busy is never cached.

```bash
node tools/meta.mjs --serve
```

```bash
node tools/meta.mjs --deploy
```

The first serves it on `127.0.0.1:8787` to try; the second copies the shared code into
`meta/lib` and deploys it with the Vercel CLI (signed in first).

## Not here

- The original's own streaming engine, its WireGuard/SOCKS5 modes and kill switch, a bundled
  FFmpeg on the desktop, and code-signed installers.

## Layout

```text
src/main/        the services behind the window (Electron main process on the desktop)
  main.js        window, tp:// scheme, menu, start-up and shutdown
  core.js        the services behind the window, started the same way on desktop and Android
  threadpool.js  imported first: a larger worker pool for disk reads and writes
  engine.js      WebTorrent facade: add, resolve links, select files, limits, remove
  resume.js      saved metadata and piece maps, so adding a torrent again is instant
  pieces.js      piece arithmetic, and the playhead focus that fetches the next pieces first
  stream-server.js  loopback HTTP range server with a per-run token
  streams.js     playback streams: open, stats, playback reports, subtitles, audio tracks
  media-tools.js optional FFmpeg: finding it, probing audio tracks, converting Dolby/DTS audio
  search.js      search: asks every index at once, merge, rank, cache, quiet searches
  indexers.js    the torrent indexes searched (Knaben, The Pirate Bay), asked directly
  browse.js      Browse rows: index queries, title grouping, enrichment
  titles.js      title pages: copies, what was watched, which copy plays an episode
  metadata.js    title information: the metadata service, else the sources; a disk cache
  preloader.js   getting a title page's first choice (or a search's best pick) ready
  prefetch.js    metadata prefetch and pictures from inside result torrents
  downloads.js   background downloads, seeding, snapshots
  library.js     playback history (JSON, atomic writes)
  settings.js    settings schema, validation, persistence
  cache.js       download-folder usage, Clear now, size and age limits
  share.js       Share to TVs: a UPnP/DLNA media server (SSDP, folders, videos relayed with ranges)
  commands.js    every command the renderer may call
  ipc.js         the commands over Electron IPC
  smoke.js       the end-to-end self-test
src/preload/preload.cjs  the contextBridge API (`window.tp`)
src/renderer/    the sandboxed UI: app.js (shell), views/ (title.js: title pages), lib/ (tv.js: the remote), styles.css
src/shared/      pure logic: release-name parsing, quality and ranking, other copies, file kinds, episodes, subtitles
src/shared/meta/ title information from Wikipedia, Wikidata and TVmaze (the app and the service share it)
meta/            the metadata service on Vercel
src/android/     the Android backend and its bridge, and the page's `window.tp` over it (tp-shim.js)
android/         the Android TV app: WebView window, Node process, TV player, updater
src/pi/          the Raspberry Pi backend: the Android bridge's commands and events, and a picture fetcher
pi/              the Raspberry Pi TV app (Python and pygame), its launcher and installer
tools/pi/        the Raspberry Pi's Node runtime (Alpine, musl), the package, and its check without a Pi
tools/make-icon.mjs  the icon generator
tools/meta.mjs   the metadata service: try it locally, deploy it
tools/android/   bundling the backend and pages, building Node.js and FFmpeg's audio decoders for Android, release APKs
test/            unit tests
```

The renderer runs sandboxed with context isolation, loads from the app's own `tp://` scheme
under a strict Content Security Policy, builds every node from text (torrent names and
overviews are never parsed as HTML), and reaches the main process only through the commands
in `commands.js`. Stream URLs carry a random per-run token.

## License

Torflix is under the MIT license or the Apache License 2.0, at your option
([LICENSE-MIT](LICENSE-MIT), [LICENSE-APACHE](LICENSE-APACHE)). The FFmpeg decoders inside the
APK are under the LGPL 2.1 or later, as above. Torflix is an experimental prototype, provided
as is, without warranty: see the [disclaimer](#disclaimer-read-this-first).
