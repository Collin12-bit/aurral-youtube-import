# YouTube Link Import for Aurral

Fill missing tracks, or whole albums, from YouTube links you choose. The plugin adds your saved videos, albums and playlists to Aurral's download sources, and Aurral downloads, checks, tags and files the audio like it does for any other source.

Aurral's own yt-dlp search can miss a recording even when you already have its link ([lklynet/aurral#2400](https://github.com/lklynet/aurral/issues/2400)). This plugin lets you hand Aurral that link.

## Install

You need Aurral 3.2.0 or later. The Docker image includes yt-dlp and FFmpeg; other installs need both on the server.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-youtube-import`.
2. Open **YouTube Link Import**, turn it on, and allow its **Download source** capability.
3. Paste one or more links into **YouTube links**, separated by spaces, and save.
4. Click **Test** to check that each link can be read.

A link can be:

- **A single video:** YouTube, YouTube Music, Shorts or `youtu.be`.
- **A YouTube Music album:** `music.youtube.com/browse/…`.
- **A playlist with one video per track:** `…/playlist?list=…`, up to 250 videos.

You can save up to 25 links. Mixes and live or upcoming streams aren't accepted. Remove links once you've used them.

## Fill a missing track

In **Wanted → Missing**, open **Manual Search** on the track, choose **YouTube Link Import**, and pick a video. The list shows every saved video, plus any videos from your saved albums and playlists that could be the track, best match first. Aurral accepts your pick even if the title on YouTube differs from the track's.

## Fill a whole album

Add the album's YouTube Music or playlist link, then add the album in Aurral, or click **Search all** in **Wanted → Missing**. Aurral asks album sources for the whole release before it searches track by track, and YouTube Link Import offers the album when:

- **Every track matches a video by title.** The matcher allows for spelling differences and composer prefixes, and keeps classical catalog numbers and movements apart.
- **YouTube credits the same artist,** and the album isn't marked as a tribute, cover or karaoke version.
- **Every track is within 1.5 seconds of the release's length.** Aurral refuses album files that are more than 2 seconds off, and YouTube's copies are often slightly trimmed.

Aurral then downloads only the tracks it's missing. Otherwise the album isn't offered, and Aurral searches for each track on its own, where the plugin offers the matching videos.

## Automatic searches and quality

Aurral also searches this plugin automatically, and its matcher decides whether a saved video fits. Sources with a lower **Priority** number, under **Advanced** on the plugin's page, are asked first.

YouTube audio is AAC, usually around 128 kbps. Automatic imports need that format allowed in your quality profile; Manual Search picks are always accepted. Keep it below your lossless and higher-bitrate formats, so Aurral prefers better copies when other sources have them and can upgrade YouTube tracks later. The plugin is never offered for upgrades itself.

## Coming from YouTube Import

This plugin was called YouTube Import (`youtube-import`) until 2.0.1. Aurral treats the new name as a separate plugin, so install YouTube Link Import, copy your links into it, and remove YouTube Import. Versions before 1.1.0 used a job-ID setting, menu actions and a schedule; those are gone.

## License

[MIT](LICENSE)

## AI disclosure

Built with Claude Code (Claude Opus 5.5). Version 1.0 was written with OpenAI Codex. Automated tests cover the main workflows with fixtures, and searches, downloads and a whole-album import were tested on a live Aurral server with real YouTube links. Behavior can vary with your versions of Aurral and yt-dlp.
