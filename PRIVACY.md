---
lang: en-GB
---

# Torflix privacy information

Last updated 8 December 2026

Torflix does not require a Torflix account and does not include advertising or telemetry. Its network features still send information to the services and peers described below.

Torflix stores settings, playback history and resume positions, title caches, torrent metadata, and downloaded torrent data on your device. Storage and sharing behavior can be controlled in Settings. The Android application disables Android's automatic app backup.

When you search or browse, Torflix sends search queries directly from your device to Knaben (`api.knaben.org`) and The Pirate Bay (`apibay.org`). Settings → Search can also enable The RarBg (`therarbg.com`) and KickassTorrents (`kickasstorrents.xyz`). The optional 1337x provider uses Knaben’s 1337x RSS search (`rss.knaben.org`). These external services may receive your IP address and request information.

For title information and artwork, Torflix sends a title's kind, name, and year to `torflix-meta.vercel.app`. The metadata service queries Wikipedia, Wikidata, and TVmaze. Its source is included in this repository under `meta/`. The service does not maintain its own database of users or requests. Its hosting platform may retain its usual request logs. If the service is disabled, unavailable or returns a different edition, Torflix may contact the information source directly. If the service cannot find a series and Torflix knows its TVmaze ID, it can request that ID directly from TVmaze. Posters load from TVmaze and Wikimedia image hosts. Requests for wide artwork send an IMDb ID to `images.metahub.space`. These services receive ordinary network request information, including your IP address.

BitTorrent connects directly to trackers and peers to find and exchange pieces of the content you select. Those participants can see your IP address and information identifying the torrent. Opening a title page can prepare its first torrent for playback; optional search preloading, preview fetching, full-video downloading, and continued sharing can create additional torrent traffic. These features have controls in Settings. Torflix does not conceal your IP address.

On desktop and Android, Torflix contacts GitHub at startup and when you check for updates in Settings. An open desktop app also checks daily while its window is visible. The response supplies the official release notes and installer information. Choosing Download update requests the installer from GitHub. These requests include ordinary connection information such as your IP address.

The optional phone remote serves a local HTTP page from your TV or computer. A single-use code shown on the player pairs a browser or remote app. Paired remotes can see the current title, artwork, watch progress and library titles. They can navigate the app and control playback. When a cover comes into view, the player uses a local thumbnail if available. If **Posters and information** is enabled, it can also fetch a poster already identified in its metadata from TVmaze or Wikimedia. These image hosts receive the player's request. The phone gets the image from the player.

The host stores a hash of each pairing key. The phone browser saves its own key on the device. HTTP traffic is unencrypted, so enable this feature on trusted Wi-Fi. Turning it off closes the listener. “Forget all remotes” invalidates the saved keys.

Continue watching sync is off until you pair two Torflix apps on your local network. While both are open, they exchange encrypted film and series titles, edition details, episode numbers, viewing positions and completion times. Each device saves its pairing key and the progress received from the other device in its local app data. **Clear history** in Library clears local and imported viewing progress on this device. Future progress from the paired device can still sync. Select **Disconnect device** in Settings to remove the pairing and its imported progress from this device.

Video playback, subtitle processing, and FFmpeg audio decoding run on your device. Torflix does not upload your playback history or local files to a Torflix account service. BitTorrent sharing is separate from this and follows your torrent and sharing settings.

The operators of external services control their own logging and privacy practices. Torflix cannot make guarantees about their retention or use of request information.

Questions and bug reports can be raised through the [Torflix issue tracker](https://github.com/gary23w/torflix/issues). Avoid including private information in a public issue.
