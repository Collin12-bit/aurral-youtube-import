# YouTube Import for Aurral

An Aurral plugin that adds YouTube links you choose to **Manual Search**, so you can fill a missing track from a specific video. Aurral downloads, checks, tags and files the audio the same way it does for its other download sources.

> **Updating from 1.0.x:** the job-ID field, menu actions and schedule are gone. Paste your links into **YouTube links** and use Manual Search instead. Files the old version staged under `/config/plugin-data/youtube-import/downloads` aren't removed automatically.

## What gap this plugin fills

Aurral's own yt-dlp search can miss a recording even when you already have its YouTube link. Aurral closed the request for pasted links in Manual Search ([lklynet/aurral#2400](https://github.com/lklynet/aurral/issues/2400)). This plugin offers those links as Manual Search results instead.

## Install

For Docker, use `ghcr.io/lklynet/aurral:nightly`, which includes yt-dlp and FFmpeg.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-youtube-import`.
2. Select **YouTube Import** and enable it, including its **Download source** capability.

## Fill a missing track

1. In **Settings → Plugins → YouTube Import**, paste one or more single-video YouTube or YouTube Music links into **YouTube links**, separated by spaces, and save. Click **Test** to check that each link can be read.
2. In **Wanted → Missing**, open **Manual Search** on the track, choose **YouTube Import**, and pick the video.

Aurral accepts a Manual Search pick even if the video's title or artist differs from the track. It still rejects files that aren't readable audio or are too small for their length.

The plugin accepts YouTube watch, Shorts, embed and live-page links, `youtu.be` links, and YouTube Music watch links, up to 25 at a time. Playlists, and live or upcoming streams, are rejected. Remove links once you've used them.

## Automatic searches

Aurral searches every enabled download source automatically for wanted tracks, including this one. The plugin returns your saved links with the artist, title, album and length YouTube reports, and Aurral's matcher decides whether one fits the track. A saved link can therefore fill a missing track without Manual Search when it clearly matches. Video details are cached for seven days, and a link that can't be read is retried after an hour. To use it only as a last resort, give it a higher **Priority** number than your other sources under **Advanced** on the plugin's page. Sources with a lower number are searched first.

YouTube audio is lossy, so the plugin is never offered for quality upgrades. It saves AAC in an M4A file, often around 128 kbps.

## License

[MIT](LICENSE).

## AI disclosure

AI tools helped write, review, and document this plugin. Automated tests cover the main workflows using fixtures, and the search, download and Test functions were run against a live Aurral nightly with real YouTube videos. Behavior can vary with the versions of Aurral and yt-dlp you run.
