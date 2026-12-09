---
lang: en-GB
---

# Torflix privacy information

Last updated: December 9, 2026

Torflix does not require a Torflix account and does not include advertising or telemetry. The community is optional, and has accounts (below). Its network features still send information to the services and peers described below.

Torflix stores settings, playback history and resume positions, title caches, torrent metadata, and downloaded torrent data on your device. Storage and sharing behavior can be controlled in Settings. The Android application disables Android's automatic app backup.

When you search or browse, Torflix sends search queries directly from your device to Knaben (`api.knaben.org`) and The Pirate Bay (`apibay.org`). Settings → Search can also enable The RarBg (`therarbg.com`) and KickassTorrents (`kickasstorrents.xyz`). The optional 1337x provider uses Knaben’s 1337x RSS search (`rss.knaben.org`). These external services may receive your IP address and request information.

For title information and artwork, Torflix sends a title's kind, name, and year to `torflix-meta.vercel.app`. The metadata service queries Wikipedia, Wikidata, and TVmaze. Its source is included in this repository under `meta/`. The service does not maintain its own database of users or requests; its hosting platform may retain its usual request logs. If this service is disabled or unavailable, the app may contact those information sources directly. Artwork is loaded from TVmaze and Wikimedia image hosts. These services receive ordinary network request information, including your IP address.

BitTorrent connects directly to trackers and peers to find and exchange pieces of the content you select. Those participants can see your IP address and information identifying the torrent. Opening a title page can prepare its first torrent for playback; optional search preloading, preview fetching, full-video downloading, and continued sharing can create additional torrent traffic. These features have controls in Settings. Torflix does not conceal your IP address.

In a browser, the web app can connect to other browsers and to Torflix on computers only, not to the rest of a swarm. For a torrent they do not have, it asks the Torflix relay (`torflix-relay.vercel.app`, source under `relay/`), which joins the swarm and sends the pieces back over HTTPS. The relay receives your IP address, the torrent's identifier and the names of the files in it that you play, as ordinary requests to a web service that its host may log; the swarm's peers and trackers then see the relay's address for those pieces, not yours. The relay serves members of Torflix Social only: the web app shows it your session, and it gives back a ticket naming your account's address, which goes with each request. It keeps pieces in memory for a short time, and in the community's database a count of the bytes each member fetched that day, kept for a week, to hold everyone to a daily allowance. It keeps no list of what a member played. Its operator can refuse a torrent or a member. Other browsers you share pieces with still see your IP address. The installed apps do not use the relay.

On Android TV, Torflix contacts GitHub at startup to check for a newer release. If an update proceeds, the APK is downloaded from GitHub and installation is handled by Android. GitHub receives ordinary request information.

Video playback, subtitle processing, and FFmpeg audio decoding run on your device. Torflix does not upload your playback history or local files to a Torflix account service; a play of a community member's post is counted as described above. BitTorrent sharing is separate from this and follows your torrent and sharing settings.

The community (Torflix Social) is optional. Until you create an account in it, Torflix sends the community service (`torflix-social.vercel.app`, source under `social/` and `src/shared/social/`) nothing. An account is a Solana wallet address: Torflix can create the wallet's key on your device, where it stays, or use a wallet in your browser. The service stores your address, the name and line you give your profile, what you post (a torrent's magnet link, title and note), your reviews of films and series, your ratings, likes, comments and reposts, whom you follow, and that you played a member's post (once a day per post, to count views). Other members can see all of that except which posts you played and what you liked. If you report a post, comment or review, the moderators see the report and who made it; a report removes nothing by itself. Moderators can remove posts, comments and reviews and can stop an account from posting; what they do is kept in a log that names the moderator's address. It stores no e-mail address, password or IP address of its own; its hosting platform and its database provider (Upstash) may retain their usual request logs. Nothing is kept there for good: the service keeps the newest 2,000 posts and reposts and deletes the oldest when one more arrives, keeps the newest 200 comments of a post and the newest 100 reviews of a title, deletes a post, comment or review 90 days after it was last written to, and deletes an account's profile, name and follows 180 days after its last sign-in. Removing a post, comment or review deletes it. Social can be turned off in Settings.

The operators of external services control their own logging and privacy practices. Torflix cannot make guarantees about their retention or use of request information.

Questions and bug reports can be raised through the [Torflix issue tracker](https://github.com/gary23w/torflix/issues). Avoid including private information in a public issue.
