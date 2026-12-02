# YouTube Import for Aurral

An Aurral plugin that adds YouTube videos, albums and playlists you choose to Aurral's download sources, so you can fill missing tracks, or a whole album, from specific YouTube links. Aurral downloads, checks, tags and files the audio the same way it does for its other download sources.

> **2.0 beta.** This branch adds album and playlist links. Use 1.1.0 from the latest release for the released version.

## What gap this plugin fills

Aurral's own yt-dlp search can miss a recording even when you already have its YouTube link. Aurral closed the request for pasted links in Manual Search ([lklynet/aurral#2400](https://github.com/lklynet/aurral/issues/2400)). This plugin offers those links as Manual Search results instead.

## Install

For Docker, use `ghcr.io/lklynet/aurral:nightly`, which includes yt-dlp and FFmpeg.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-youtube-import`.
2. Select **YouTube Import** and enable it, including its **Download source** capability.

## Fill a missing track

1. In **Settings → Plugins → YouTube Import**, paste one or more YouTube or YouTube Music links into **YouTube links**, separated by spaces, and save. A link can be a single video, a YouTube Music album page, or a playlist with one video per track. Click **Test** to check that each link can be read.
2. In **Wanted → Missing**, open **Manual Search** on the track, choose **YouTube Import**, and pick the video.

Manual Search lists every saved video, plus the videos from saved albums and playlists that could be the track: a matching title (and length, when both are known), or the video at the track's own position on the same album.

Aurral accepts a Manual Search pick even if the video's title or artist differs from the track. It still rejects files that aren't readable audio or are too small for their length.

The plugin accepts YouTube watch, Shorts, embed and live-page links, `youtu.be` links, YouTube Music watch links, YouTube Music album pages (`music.youtube.com/browse/…`) and playlist pages (`…/playlist?list=…`), up to 25 links at a time. A playlist can have up to 250 videos. Mixes, and live or upcoming streams, are rejected. Remove links once you've used them.

## Fill an album

When several tracks of a release are missing, Aurral first asks its album sources for the whole release. YouTube Import offers a saved album or playlist when every track on the release matches one of its videos. The matcher tolerates composer prefixes, arrangement notes and spelling differences, keeps classical catalog numbers and movements apart, and uses lengths to break ties.

Aurral then picks the tracks it's missing, and only those are downloaded and tagged. Large albums download in the background while Aurral checks on them, for up to a day. If any track on the release has no matching video, for example because the playlist is missing it or YouTube hides it, the album isn't offered. Aurral then searches for each missing track on its own, and the plugin offers the matching videos from your saved albums.

## Automatic searches

Aurral searches every enabled download source automatically for wanted tracks and albums, including this one. For tracks, the plugin returns your saved videos with the artist, title, album and length YouTube reports, and Aurral's matcher decides whether one fits the track. A saved link can therefore fill a missing track without Manual Search when it clearly matches. Video details are cached for seven days, and a link that can't be read is retried after an hour. To use it only as a last resort, for tracks and albums, give it a higher **Priority** number than your other sources under **Advanced** on the plugin's page. Sources with a lower number are searched first.

YouTube audio is lossy, so the plugin is never offered for quality upgrades. It saves AAC in an M4A file, often around 128 kbps.

## License

[MIT](LICENSE).

## AI disclosure

AI tools helped write, review, and document this plugin. Automated tests cover the main workflows using fixtures, and the search, download and Test functions were run against a live Aurral nightly with real YouTube videos. Behavior can vary with the versions of Aurral and yt-dlp you run.
