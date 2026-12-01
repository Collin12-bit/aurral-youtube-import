# YouTube Import for Aurral

An Aurral plugin that downloads audio from a single YouTube or YouTube Music video. It can fill a missing track by job ID or stage an M4A. **Aurral Nightly is currently required for either import workflow.** The latest stable release, [v3.2.0](https://github.com/lklynet/aurral/releases/tag/v3.2.0), shipped before **File on disk** and its import API. Saving an M4A with the job ID blank also works on stable.

## Why this plugin exists

Aurral's yt-dlp search can miss a recording even when you already have its YouTube link. Aurral closed the request for pasted links in Manual Search and suggested **File on disk**. This plugin downloads the audio on the Aurral server and hands it to the existing file import, so you can fill the missing track without obtaining and transferring the audio separately. [Closed upstream request](https://github.com/lklynet/aurral/issues/2400)

## Install

For Docker, use `ghcr.io/lklynet/aurral:nightly`, which includes yt-dlp and FFmpeg. On a native install, make a current yt-dlp and FFmpeg available on Aurral's `PATH`.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-youtube-import`.
2. Select **YouTube Import** and enable it. Enable **Aurral API** access for direct import by job ID. Aurral supplies the credential automatically and grants the plugin administrator API access.

Aurral's [plugin API](https://github.com/lklynet/aurral/blob/main/backend/services/plugins/plugin-api.md) is in beta. An Aurral update can affect plugin compatibility.

## Download or import

In **Settings → Plugins → YouTube Import**, save an individual video URL. The plugin accepts YouTube watch, Shorts, embed, and live-page links, `youtu.be` links, and YouTube Music watch links. Playlists and active or upcoming streams are rejected. Available recordings of past streams can be downloaded.

- **Import into a specific track.** In **Wanted → Missing**, click the track's **ⓘ** button and copy the **ID** at the bottom. Paste it into **Missing-track job ID**. The plugin checks that the job can be imported before it downloads.
- **Stage audio for manual import.** Leave the ID blank. In **Manual Search → File on disk**, select the M4A under `/config/plugin-data/youtube-import/downloads`. If you set `FILE_BROWSE_ROOTS` and the folder is hidden, enter the full file path or add the folder to your browse roots. Substitute your Aurral data path for `/config` if needed.

The plugin uses these entry points because Aurral's plugin API provides no custom fields or actions inside Manual Search or on a missing track:

- **Run immediately.** Use **Download saved YouTube link** from the track's Library album menu. The plugin checks that a saved job belongs to that album. If the album isn't in the Library, use **Download YouTube audio** from a playlist menu.
- **Run automatically.** Turn on **Download saved link automatically** and keep Aurral's **schedule** capability enabled. Aurral checks about every 15 minutes. Saving settings doesn't start a run. The capability lets Aurral run scheduled checks, and the plugin switch lets a check download the saved link. Click **Test** to see the last result before changing the URL or job ID.

Aurral records imports in **Activity**. A completed saved request is skipped on later checks. To queue another, change the URL or job ID. After a failed run, the schedule waits at least an hour before retrying, doubles the delay after the next failure, and stops after three failures for the same saved request. A successful menu action clears the failure state. Changing the video or job ID starts a fresh request.

Aurral copies imported audio into the Library. The plugin removes its own automatic-import copy after success or when Aurral reports the target already filled. Failed automatic imports retain their staged copy for retry. Files staged for manual import stay available for seven days, then the plugin's next scheduled check removes them. Reusing a staged file refreshes its age. Abandoned automatic-import copies and interrupted download folders are removed after one day. Keep the schedule capability enabled for cleanup.

YouTube audio is lossy. The plugin saves it as AAC in an M4A file, often around 128 kbps. Aurral's manual import can accept a recognized tier even if your quality profile excludes that tier for automatic downloads.

## Troubleshooting

- **Check status.** Click **Test** to check yt-dlp, FFmpeg, and the saved request or its last result. This check does not download or import audio. Details appear in the Aurral server log under `plugin:youtube-import`.
- **YouTube requires sign-in.** YouTube may be challenging your server's connection or restricting that video. Try an accessible recording and check the yt-dlp diagnostics in the server log.
- **Update yt-dlp.** Use a version that supports `--js-runtimes`. On Docker, update the Aurral image. On a native install, update the binary that Aurral finds on its `PATH`.
- **The job ID doesn't exist.** Copy the ID again from the track's **ⓘ** details in **Wanted → Missing**.
- **The track isn't in Wanted → Missing right now.** Check its status in Aurral and retry when it appears in **Wanted → Missing**.
- **The track is unmonitored or the job is a quality upgrade.** Enable monitoring if you want to fill the track, and use the missing track's ID.
- **Aurral answered HTTP 404.** Check that your Aurral build includes the job files endpoint and that your proxy routes API requests correctly.

## License

[MIT](LICENSE).

## AI disclosure

AI tools helped write, review, and document this plugin. Automated tests cover the main workflows using fixtures. Behavior can vary with the versions of Aurral and yt-dlp you run.
