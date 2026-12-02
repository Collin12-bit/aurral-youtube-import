# Changelog

## 2.0.1

Renamed to **YouTube Link Import** (`youtube-link-import`), so it's clear how it differs from Aurral's own YouTube source. Aurral treats the new name as a separate plugin: install YouTube Link Import, copy your links into it, and remove YouTube Import. Nothing else changed.

## 2.0.0

YouTube Import now fills whole albums.

- Save YouTube Music album pages and playlists alongside single videos.
- Manual Search on a missing track lists the matching videos from your saved albums, best match first.
- When Aurral looks for a whole album, the plugin offers a saved album that matches every track by title, credits the same artist, isn't a tribute or cover version, and fits Aurral's length check. Aurral then downloads only the tracks it's missing.
- The title matcher allows for spelling differences and composer prefixes, and keeps classical catalog numbers and movements apart.
- The plugin's log shows each likely match, download and album decision.

**Updating from 1.1.0:** your saved links carry over.

## 1.1.0

YouTube Import now works inside Manual Search.

- Save one or more YouTube or YouTube Music links in the plugin's settings, then open **Manual Search** on a missing track, choose **YouTube Import**, and pick the video. Aurral downloads, checks, tags and files it like any other download source.
- No more job IDs, menu actions or schedule. The plugin no longer needs Aurral API access.
- Video titles are cleaned up before Aurral sees them ("(Official Video)", "[4K Remaster]", "M/V"), and the artist is taken from YouTube Music or the uploading channel.
- **Test** checks yt-dlp and FFmpeg and confirms every saved link can be read.
- Automatic searches also see your saved links, and Aurral's matcher decides whether one fits. Raise the plugin's **Priority** number under Advanced to use it only as a last resort.

**Updating from 1.0.x:** your saved URL and job ID are no longer used. Paste links into **YouTube links** instead. Files the old version staged under `/config/plugin-data/youtube-import/downloads` aren't removed automatically.

Aurral Nightly is currently required.

## 1.0.1

Documentation update.

## 1.0.0

First public release.
