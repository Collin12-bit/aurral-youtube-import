import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import plugin, {
  describeAlbum, describeVideo, matchAlbumPlaylist, parseAlbumLink, parseVideo, savedLinks,
} from "../plugins/youtube-link-import/index.js";

const id = "abc123DEF45";
const watch = `https://www.youtube.com/watch?v=${id}`;
const music = "musicTrack1";
const dead = "deadVideo00";
const albumId = "OLAK5uy_fixture1";
const albumLink = `https://music.youtube.com/playlist?list=${albumId}`;
const albumJson = JSON.stringify({ id: albumId, title: "Album - Record", playlist_count: 4, entries: [
  { id: music, title: "Song", duration: 201, channel: "Band - Topic" },
  { id: "musicTrack2", title: "Other Song", duration: 240, channel: "Band - Topic" },
  { title: "[Private video]" },
  { id: "musicTrack3", title: "Closing Theme", duration: 180, channel: "Band - Topic" },
] });

// A fake yt-dlp on PATH: metadata for known ids, an unavailable video, and a
// download that writes a fixture file where -o points.
async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), "aurral-youtube-import-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const bin = join(folder, "bin");
  const dataFolder = join(folder, "data");
  const calls = join(folder, "calls");
  await mkdir(bin);
  await writeFile(join(bin, "yt-dlp"), `#!/bin/sh
case "$2" in
  --version) echo 2026.11.01; exit ;;
  --help) echo --js-runtimes; exit ;;
esac
for last; do :; done
echo "$*" >> '${calls}'
case "$*" in
  *--flat-playlist*) echo '${albumJson}' ;;
  *--dump-single-json*)
    case "$last" in
      *${dead}) echo 'ERROR: [youtube] ${dead}: This video is unavailable' >&2; exit 1 ;;
      *${music}) echo '{"id":"${music}","title":"Song","track":"Song","artists":["Band"],"album":"Record","duration":201,"abr":129.5,"webpage_url_domain":"music.youtube.com"}' ;;
      *) echo '{"id":"${id}","title":"Band - Other Song (Official Video)","channel":"BandVEVO","duration":240.4,"abr":128}' ;;
    esac ;;
  *)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -o ]; then printf fixture > "$(echo "$2" | sed 's/%(ext)s/m4a/')"; fi
      shift
    done ;;
esac
`, { mode: 0o755 });
  await writeFile(join(bin, "ffmpeg"), `#!/bin/sh
[ "$1" = -version ] && { echo ffmpeg version fixture; exit; }
echo "$*" >> '${folder}/ffmpeg'
while [ "$#" -gt 1 ]; do [ "$1" = -i ] && input=$2; shift; done
cp "$input" "$1"
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const callCount = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { folder, dataFolder, callCount };
}

test("only single YouTube videos are canonicalized", () => {
  for (const url of [`https://youtu.be/${id}?list=abc`, watch, ...["shorts", "embed", "live"]
    .map((type) => `https://www.youtube.com/${type}/${id}`)]) {
    assert.deepEqual(parseVideo(url), { kind: "video", id, url: watch });
  }
  const musicUrl = `https://music.youtube.com/watch?v=${id}`;
  assert.deepEqual(parseVideo(musicUrl), { kind: "video", id, url: musicUrl });
  for (const url of ["https://youtube.com/playlist?list=abc", `https://youtube.com.example.net/watch?v=${id}`,
    `https://name@youtube.com/watch?v=${id}`, `https://youtube.com:8080/watch?v=${id}`, ""]) {
    assert.throws(() => parseVideo(url), /one YouTube/);
  }
});

test("saved links are split, deduplicated and capped", () => {
  const { videos, albums, invalid, extra } = savedLinks(`${watch}, https://youtu.be/${id}\nnot-a-link
    https://music.youtube.com/watch?v=${music} ${albumLink}`);
  assert.deepEqual(videos.map((video) => video.id), [id, music]);
  assert.deepEqual(albums, [{ kind: "album", id: albumId, url: albumLink }]);
  assert.deepEqual(invalid, ["not-a-link"]);
  assert.equal(extra, 0);
  const many = Array.from({ length: 27 }, (_, index) => `https://youtu.be/${String(index).padStart(11, "x")}`);
  assert.equal(savedLinks(many.join(" ")).videos.length, 25);
  assert.equal(savedLinks(many.join(" ")).extra, 2);
  assert.deepEqual(savedLinks(undefined), { videos: [], albums: [], invalid: [], extra: 0 });
});

test("video details read YouTube Music fields and plain video titles", () => {
  assert.deepEqual(describeVideo({ id: music, title: "Song", track: "Song", artists: ["A", "B"],
    album: "Record", duration: 201, abr: 129.5 }), {
    id: music, title: "Song", artist: "A, B", album: "Record", durationMs: 201_000,
    format: "m4a", bitrate: 130, music: true,
  });
  const video = describeVideo({ id, title: "Band - Other Song (Official Video) [HD]", channel: "BandVEVO", duration: 240 });
  assert.equal(video.artist, "Band");
  assert.equal(video.title, "Other Song");
  assert.equal(video.music, false);
  const topic = describeVideo({ id, title: "Other Song", channel: "Band - Topic" });
  assert.deepEqual([topic.artist, topic.title], ["Band", "Other Song"]);
  // Titles seen on real uploads.
  for (const [title, channel, artist, expected] of [
    ["Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)", "Rick Astley", "Rick Astley", "Never Gonna Give You Up"],
    ["Queen – Bohemian Rhapsody (Official Video Remastered)", "Queen Official", undefined, "Bohemian Rhapsody"],
    ["PSY - GANGNAM STYLE(강남스타일) M/V", "officialpsy", undefined, "GANGNAM STYLE(강남스타일)"],
    ["Ed Sheeran - Shape of You [Official Video]", "Ed Sheeran", "Ed Sheeran", "Shape of You"],
    ["Band - Song (Live Video)", "Band", undefined, "Song (Live Video)"],
    ["Band - Song (Remastered 2011) [Lyrics]", "Band", undefined, "Song (Remastered 2011)"],
  ]) {
    assert.equal(describeVideo({ id, title, channel, artist }).title, expected, title);
  }
  // A dash that doesn't start with the channel's artist stays in the title.
  const unrelated = describeVideo({ id, title: "Intro - Live at Home", channel: "Band" });
  assert.deepEqual([unrelated.artist, unrelated.title], ["Band", "Intro - Live at Home"]);
});

test("search lists saved videos, caches details and skips upgrades and dead links", async (t) => {
  const { dataFolder, callCount } = await fixture(t);
  const settings = { links: `${watch} https://music.youtube.com/watch?v=${music} https://youtu.be/${dead} typo` };
  const track = { title: "Song", artist: "Band" };
  const results = await plugin.downloadSource.search({ settings, dataFolder, track, upgrade: null });
  assert.deepEqual(results, [
    { id: music, title: "Song", artist: "Band", album: "Record", durationMs: 201_000, format: "m4a",
      bitrate: 130, data: { id: music, music: true } },
    { id, title: "Other Song", artist: "Band", album: null, durationMs: 240_400, format: "m4a",
      bitrate: 128, data: { id, music: false } },
  ]);
  assert.equal(await callCount(), 3);

  // Details, including the dead link's failure, come from the cache.
  await plugin.downloadSource.search({ settings, dataFolder, track, upgrade: null });
  assert.equal(await callCount(), 3);
  assert.deepEqual(await plugin.downloadSource.search({ settings, dataFolder, track, upgrade: { currentTier: null } }), []);
  assert.deepEqual(await plugin.downloadSource.search({ settings: {}, dataFolder, track, upgrade: null }), []);

  // Removing a link drops it from the cache.
  await plugin.downloadSource.search({ settings: { links: watch }, dataFolder, track, upgrade: null });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dataFolder, "videos.json"), "utf8"))), [id]);
});

test("download saves the chosen video as M4A in Aurral's folder", async (t) => {
  const { folder } = await fixture(t);
  const directory = join(folder, "job");
  await mkdir(directory);
  const result = { id: music, title: "Song/Part 1", artist: "Band", data: { id: music, music: true } };
  const { path } = await plugin.downloadSource.download({ result, directory });
  assert.equal(path, "Band - Song_Part 1.m4a");
  assert.equal(await readFile(join(directory, path), "utf8"), "fixture");
  await assert.rejects(plugin.downloadSource.download({ result: { ...result, data: { id: "../x" } }, directory }),
    /no YouTube video/);
});

test("Test reports setup, invalid links and unusable videos", async (t) => {
  const { dataFolder } = await fixture(t);
  assert.match((await plugin.test({ settings: {}, dataFolder })).message,
    /^yt-dlp 2026\.11\.01 and ffmpeg version fixture\. Save a YouTube link/);
  await assert.rejects(plugin.test({ settings: { links: `${watch} typo` }, dataFolder }), /Not a YouTube video, album or playlist link: typo/);
  assert.equal((await plugin.test({ settings: { links: watch }, dataFolder })).message,
    "1 ready for Manual Search: Band – Other Song");
  await assert.rejects(plugin.test({ settings: { links: `${watch} https://youtu.be/${dead}` }, dataFolder }),
    /1 of 2 links can't be used\. deadVideo00: This video is unavailable\./);
});

test("album links accept YouTube Music albums and playlists but not mixes or videos", () => {
  const browse = "https://music.youtube.com/browse/MPREb_gTAcphH99wE";
  assert.deepEqual(parseAlbumLink(`${browse}?si=share`), { kind: "album", id: "MPREb_gTAcphH99wE", url: browse });
  assert.deepEqual(parseAlbumLink("https://youtube.com/playlist?list=PL123456789&si=x"),
    { kind: "album", id: "PL123456789", url: "https://www.youtube.com/playlist?list=PL123456789" });
  assert.equal(parseAlbumLink(albumLink).url, albumLink);
  for (const value of [watch, `${watch}&list=PL123456789`, "https://www.youtube.com/playlist?list=RD123456789",
    "https://music.youtube.com.example.org/browse/MPREb_gTAcphH99wE"]) {
    assert.throws(() => parseAlbumLink(value), /album or a YouTube playlist/);
  }
});

test("albums are credited to their tracks' channel and keep hidden positions", () => {
  const album = describeAlbum(JSON.parse(albumJson));
  assert.deepEqual([album.title, album.artist, album.count], ["Record", "Band", 4]);
  assert.deepEqual(album.tracks.map(({ position, title, id }) => [position, title, id]), [
    [1, "Song", music], [2, "Other Song", "musicTrack2"], [3, "[Private video]", null], [4, "Closing Theme", "musicTrack3"],
  ]);
  assert.equal(album.tracks[0].music, true);
  // A playlist someone made is credited to the artist, not to its owner.
  const made = describeAlbum({ id: "PL123456789", title: "My mix", channel: "Some Listener",
    entries: [{ id, title: "Band - Song (Official Video)", channel: "BandVEVO" }] });
  assert.deepEqual([made.artist, made.tracks[0].title, made.tracks[0].artist], ["Band", "Song", "Band"]);
});

// Matcher cases carried over from the album preview.
const entry = (title, index, extra = {}) => ({ title, id: `abc123DEF${String(index).padStart(2, "0")}`, ...extra });
const reference = (titles) => titles.map((title, index) => ({ title, number: index + 1, disc: 1 }));

test("album titles keep their track numbers when YouTube omits, hides or reorders a video", () => {
  const first = entry("First", 1);
  const third = entry("THIRD (Official Music Video)", 3);
  for (const entries of [[first, third], [first, { title: "[Private video]", id: null }, third], [third, first]]) {
    const { tracks, skipped } = matchAlbumPlaylist(entries, reference(["First", "Second", "Third"]));
    assert.deepEqual(tracks.map(({ title, number, entry: { id } }) => [title, number, id]),
      [["First", 1, first.id], ["Third", 3, third.id]]);
    assert.equal(skipped, 1);
  }
  assert.deepEqual(matchAlbumPlaylist([first, entry("First", 2)], reference(["First", "Second"])).tracks, []);
  assert.deepEqual(matchAlbumPlaylist([entry("Third (Live)", 3)], reference(["First", "Second", "Third"])).tracks, []);
});

test("classical catalog and movement identify tracks across discs", () => {
  const discs = [
    { disc: 1, number: 1, title: "Suite For Cello Solo No.1 In G, BWV 1007, Prélude" },
    { disc: 1, number: 3, title: "Suite For Cello Solo No.1 In G, BWV 1007, Courante" },
    { disc: 2, number: 1, title: "Suite For Cello Solo No.3 In C, BWV 1009, Prélude" },
  ];
  const entries = [
    entry("J.S. Bach: Suite for Solo Cello No. 1 in G Major, BWV 1007: I. Prelude", 1),
    { title: "Unreleased", id: null },
    entry("J.S. Bach: Suite for Cello Solo No. 1 in G, BWV 1007: III. Courante", 3),
    entry("J.S. Bach: Suite for Solo Cello No. 3 in C Major, BWV 1009: I. Prélude", 4),
  ];
  assert.deepEqual(matchAlbumPlaylist(entries, discs).tracks.map(({ disc, number, entry: { id } }) => [disc, number, id]),
    [[1, 1, entries[0].id], [1, 3, entries[2].id], [2, 1, entries[3].id]]);
});

test("recording versions, work numbers, composers and arrangements stay distinct", () => {
  const fauré = matchAlbumPlaylist([
    entry("Fauré: Trois Mélodies, Op. 7: Après un rêve", 1),
    entry("Fauré: Tristesse, Op. 6, No. 3", 2),
    entry("Bizet: Adieux de l’hôtesse arabe (Live)", 3),
  ], reference(["Trois Mélodies, Op.7: Après un rêve", "Tristesse, Op.6, No.2", "Adieux de l’hôtesse arabe"]));
  assert.deepEqual([fauré.tracks.map(({ number }) => number), fauré.skipped], [[1], 2]);
  const entries = [
    "Duparc: Chanson triste",
    "Handel: Violin Sonata in D Major, HWV 371: III. Larghetto (Arr. Maisky for Cello & Piano)",
    "Elgar: Cello Concerto in E Minor, Op. 85: III. Adagio",
    "Elgar: Cello Concerto in E Minor, Op. 85: I. Adagio – Moderato",
  ].map(entry);
  const result = matchAlbumPlaylist(entries, reference(["Chanson triste",
    "Violin Sonata in D major, Op.1, No.13, HWV 371, 3. Larghetto",
    "Cello Concerto in E minor, Op.85, Adagio - Moderato", "Cello Concerto in E minor, Op.85, Adagio"]));
  assert.deepEqual(result.tracks.map(({ entry: { id } }) => id), [0, 1, 3, 2].map((i) => entries[i].id));
});

test("neighbors place repeated titles, durations break ties, and a gap is tolerated", () => {
  const titles = ["First anchor", "Lied ohne Worte", "Middle anchor", "Lied ohne Worte", "Last anchor"];
  const entries = titles.map(entry);
  const match = (source) => matchAlbumPlaylist(source, reference(titles)).tracks;
  assert.deepEqual(match(entries).map(({ entry: { id } }) => id), entries.map(({ id }) => id));
  assert.deepEqual(match([entries[0], entries[2], entries[3], entries[4]]).map(({ number }) => number), [1, 3, 4, 5]);
  const gap = match([entries[0], { title: "Unreleased", id: null }, ...entries.slice(1)]);
  assert.deepEqual(gap.map(({ entry: { id } }) => id), entries.map(({ id }) => id));
  assert.equal(gap[1].reason, "neighboring tracks");

  const timed = [{ disc: 1, number: 1, title: "Lied ohne Worte", durationMs: 120_000 }];
  const candidates = [entry("Lied ohne Worte", 1, { durationMs: 121_000 }),
    entry("Lied ohne Worte", 2, { durationMs: 170_000 }), entry("Different track", 3, { durationMs: 120_000 })];
  const tie = matchAlbumPlaylist(candidates, timed);
  assert.deepEqual([tie.tracks[0].entry.id, tie.tracks[0].reason], [candidates[0].id, "title and duration"]);
  assert.equal(matchAlbumPlaylist(candidates.slice(1), timed).tracks.length, 0);
});

test("a complete playlist in album order still leaves retitled tracks to review", () => {
  const titles = ["Opening", "Second anchor", "Third anchor", "Fourth anchor", "Closing anchor",
    "Translated title", "Night, Op. 48", "Another translation"];
  const source = [...titles.slice(0, 5), "Other language", "Romance, Op. 44", "Different language"];
  const entries = source.map((title, i) => entry(title, i, { durationMs: 120_000 }));
  const timed = titles.map((title, i) => ({ title, number: i + 1, disc: 1, durationMs: 120_000 }));
  const result = matchAlbumPlaylist(entries, timed);
  assert.deepEqual([result.tracks.map(({ number }) => number), result.skipped], [[1, 2, 3, 4, 5], 3]);
  assert.ok(result.tracks.every(({ reason }) => reason === "title and duration"));
});

test("search offers a saved album's videos only for tracks they could be", async (t) => {
  const { dataFolder, callCount } = await fixture(t);
  const settings = { links: albumLink };
  const results = (track) => plugin.downloadSource.search({ settings, dataFolder, track, upgrade: null })
    .then((list) => list.map(({ id: result, title, album }) => [result, title, album]));
  assert.deepEqual(await results({ title: "Other Song", artist: "Band" }), [["musicTrack2", "Other Song", "Record"]]);
  assert.deepEqual(await results({ title: "Nothing like it", artist: "Band" }), []);
  // The track's own position on the same album, when the lengths agree.
  assert.deepEqual(await results({ title: "Main Title", album: "Record", trackNumber: 4, durationMs: 180_500 }),
    [["musicTrack3", "Closing Theme", "Record"]]);
  assert.deepEqual(await results({ title: "Main Title", album: "Record", trackNumber: 4, durationMs: 260_000 }), []);
  assert.deepEqual(await results({ title: "Main Title", album: "Other", trackNumber: 4, durationMs: 180_500 }), []);
  assert.equal(await callCount(), 1);
  assert.equal((await plugin.test({ settings, dataFolder })).message,
    "1 ready for Manual Search: Band – Record (3 of 4 videos)");
});

test("an album is offered only as the whole release and downloads just the kept tracks", async (t) => {
  const { folder, dataFolder } = await fixture(t);
  const settings = { links: albumLink };
  const release = (titles) => ({ artist: "Band", title: "Record", releaseMbid: null, releaseGroupMbid: null,
    tracks: titles.map((title, index) => ({ title, trackNumber: index + 1, discNumber: 1, durationMs: null })) });
  const album = release(["Song", "Other Song", "Closing Theme"]);
  const source = plugin.downloadSource;
  const [result] = await source.searchAlbum({ settings, dataFolder, album, upgrade: null });
  assert.deepEqual(result, { id: albumId, title: "Record", artist: "Band", trackCount: 3, format: "m4a",
    data: { kind: "album", id: albumId, url: albumLink } });
  // A release track without a video, or an upgrade, gets no album.
  assert.deepEqual(await source.searchAlbum({ settings, dataFolder, album: release(["Song", "Other Song", "Hidden", "Closing Theme"]), upgrade: null }), []);
  assert.deepEqual(await source.searchAlbum({ settings, dataFolder, album, upgrade: { currentTier: null } }), []);

  const { pending } = await source.downloadAlbum({ settings, dataFolder, result, album, directory: join(folder, "unused") });
  const listed = await source.listFiles({ dataFolder, id: pending });
  assert.deepEqual(listed.map(({ path }) => path),
    ["Band/Record/01 - Song.m4a", "Band/Record/02 - Other Song.m4a", "Band/Record/03 - Closing Theme.m4a"]);
  assert.ok(listed.every(({ size }) => size > 0));

  await source.keepFiles({ dataFolder, id: pending, paths: [listed[0].path, listed[2].path] });
  const directory = join(folder, "aurral");
  let status;
  for (let poll = 0; poll < 100 && !(status = await source.status({ dataFolder, id: pending, directory })).done; poll++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(status, { done: true });
  assert.equal(await readFile(join(directory, listed[0].path), "utf8"), "fixture");
  assert.equal(await readFile(join(directory, listed[2].path), "utf8"), "fixture");
  await assert.rejects(readFile(join(directory, listed[1].path)));
  const tags = await readFile(join(folder, "ffmpeg"), "utf8");
  assert.match(tags, /-metadata title=Closing Theme -metadata artist=Band -metadata album_artist=Band -metadata album=Record -metadata track=3\/3 -metadata disc=1\/1/);

  await source.discard({ dataFolder, id: pending });
  await assert.rejects(source.listFiles({ dataFolder, id: pending }), /no longer available/);
});

test("multi-disc albums are listed in disc folders", async (t) => {
  const { folder, dataFolder } = await fixture(t);
  const album = { artist: "Band", title: "Record", tracks: [
    { title: "Song", trackNumber: 1, discNumber: 1 }, { title: "Other Song", trackNumber: 2, discNumber: 1 },
    { title: "Closing Theme", trackNumber: 1, discNumber: 2 }] };
  const settings = { links: albumLink };
  const [result] = await plugin.downloadSource.searchAlbum({ settings, dataFolder, album, upgrade: null });
  const { pending } = await plugin.downloadSource.downloadAlbum({ settings, dataFolder, result, album, directory: folder });
  assert.deepEqual((await plugin.downloadSource.listFiles({ dataFolder, id: pending })).map(({ path }) => path),
    ["Band/Record/CD1/01 - Song.m4a", "Band/Record/CD1/02 - Other Song.m4a", "Band/Record/CD2/01 - Closing Theme.m4a"]);
});

test("an unrelated title is never filled by position and length alone", async (t) => {
  // Three titles match and the fourth is a different song with the right
  // position and length. Tagging it as the release's track would hide the swap.
  const titles = ["Opening", "Second Song", "Third Song", "Closing Theme"];
  const entries = [...titles.slice(0, 3), "Completely Unrelated Song"]
    .map((title, i) => entry(title, i, { durationMs: 120_000 }));
  const timed = titles.map((title, i) => ({ title, number: i + 1, disc: 1, durationMs: 120_000 }));
  const result = matchAlbumPlaylist(entries, timed);
  assert.deepEqual([result.tracks.map(({ number }) => number), result.skipped], [[1, 2, 3], 1]);

  // The album isn't offered, and the track search shows the video under its
  // own title for the person to judge.
  const { folder, dataFolder } = await fixture(t);
  const swapped = JSON.parse(albumJson);
  swapped.entries[3].title = "Completely Unrelated Song";
  swapped.entries.splice(2, 1);
  await writeFile(join(folder, "bin", "yt-dlp"), (await readFile(join(folder, "bin", "yt-dlp"), "utf8"))
    .replace(albumJson, JSON.stringify(swapped)));
  const settings = { links: albumLink };
  const album = { artist: "Band", title: "Record", tracks: ["Song", "Other Song", "Closing Theme"]
    .map((title, i) => ({ title, trackNumber: i + 1, discNumber: 1, durationMs: [201_000, 240_000, 180_000][i] })) };
  assert.deepEqual(await plugin.downloadSource.searchAlbum({ settings, dataFolder, album, upgrade: null }), []);
  const [suggestion] = await plugin.downloadSource.search({ settings, dataFolder, upgrade: null,
    track: { title: "Closing Theme", album: "Record", trackNumber: 3, durationMs: 180_000 } });
  assert.equal(suggestion.title, "Completely Unrelated Song");
});

test("looking up some links keeps the cached details of the others", async (t) => {
  const { dataFolder, callCount } = await fixture(t);
  const settings = { links: `${watch} ${albumLink}` };
  const track = { title: "Other Song" };
  await plugin.downloadSource.search({ settings, dataFolder, track, upgrade: null });
  assert.equal(await callCount(), 2);
  const album = { artist: "Band", title: "Record", tracks: ["Song", "Other Song", "Closing Theme"]
    .map((title, i) => ({ title, trackNumber: i + 1, discNumber: 1 })) };
  const [result] = await plugin.downloadSource.searchAlbum({ settings, dataFolder, album, upgrade: null });
  await plugin.downloadSource.downloadAlbum({ settings, dataFolder, result, album, directory: dataFolder });
  await plugin.downloadSource.search({ settings, dataFolder, track, upgrade: null });
  assert.equal(await callCount(), 2);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dataFolder, "videos.json"), "utf8"))).sort(),
    [albumId, id].sort());
});

test("an album is offered only when YouTube credits the requested artist and it isn't a tribute", async (t) => {
  const { folder, dataFolder } = await fixture(t);
  const titles = ["Speak to Me", "Breathe", "Time"];
  const release = (artist = "Pink Floyd", title = "The Dark Side of the Moon") => ({ artist, title,
    tracks: titles.map((name, i) => ({ title: name, trackNumber: i + 1, discNumber: 1, durationMs: 200_000 })) });
  const playlist = (title, channel, entryTitle = (name) => name) => ({ id: albumId, title, playlist_count: 3,
    entries: titles.map((name, i) => ({ id: `floydTrack${i}`, title: entryTitle(name), duration: 200, channel })) });
  const offered = async (info, album = release()) => {
    const fake = join(folder, "bin", "yt-dlp");
    await writeFile(fake, (await readFile(fake, "utf8")).replace(/echo '\{"id":"OLAK5uy_fixture1".*' ;;/, `echo '${JSON.stringify(info)}' ;;`));
    await rm(join(dataFolder, "videos.json"), { force: true });
    return (await plugin.downloadSource.searchAlbum({ settings: { links: albumLink }, dataFolder, album, upgrade: null }))
      .map(({ title, artist }) => `${artist} – ${title}`);
  };
  // Codex's case: every title and length matches, but another band plays it.
  assert.deepEqual(await offered(playlist("Pink Floyd Tribute", "Tribute Band")), []);
  // The real artist's album requested for someone else, and a tribute
  // channel whose name contains the artist's.
  assert.deepEqual(await offered(playlist("Album - The Dark Side of the Moon", "Pink Floyd - Topic"),
    release("The Pink Floyd Tribute Band")), []);
  assert.deepEqual(await offered(playlist("The Dark Side of the Moon", "Pink Floyd Tribute Band")), []);
  // The right channel, but the playlist says it's a tribute.
  assert.deepEqual(await offered(playlist("The Dark Side of the Moon (A Tribute)", "Pink Floyd")), []);
  assert.deepEqual(await offered(playlist("Album", "Pink Floyd", (name) => `${name} (Karaoke Version)`)), []);
  // The artist's own album, or a playlist whose videos are the artist's.
  assert.deepEqual(await offered(playlist("Album - The Dark Side of the Moon", "Pink Floyd - Topic")),
    ["Pink Floyd – The Dark Side of the Moon"]);
  assert.deepEqual(await offered({ ...playlist("My favourites", null), channel: "Some Listener",
    entries: playlist("", "PinkFloydVEVO").entries }), ["Pink Floyd – The Dark Side of the Moon"]);
  // A tribute is fine when that's the album Aurral asked for.
  assert.deepEqual(await offered(playlist("A Tribute to Pink Floyd", "Tribute Band"),
    release("Tribute Band", "A Tribute to Pink Floyd")), ["Tribute Band – A Tribute to Pink Floyd"]);
});

test("an album isn't offered when a track's length is outside Aurral's two-second album window", async (t) => {
  const { dataFolder } = await fixture(t);
  const settings = { links: albumLink };
  // The fixture's videos run 201, 240 and 180 seconds.
  const album = (lengths) => ({ artist: "Band", title: "Record", tracks: ["Song", "Other Song", "Closing Theme"]
    .map((title, i) => ({ title, trackNumber: i + 1, discNumber: 1, durationMs: lengths[i] })) });
  const offered = async (lengths) => (await plugin.downloadSource.searchAlbum({
    settings, dataFolder, album: album(lengths), upgrade: null })).length;
  assert.equal(await offered([201_000, 240_000, 180_000]), 1);
  assert.equal(await offered([202_400, 238_600, 180_000]), 1);
  assert.equal(await offered([null, 240_000, null]), 1);
  // A real case: YouTube Music's copy ran about two seconds short on most tracks.
  assert.equal(await offered([203_300, 240_000, 180_000]), 0);
  assert.equal(await offered([201_000, 240_000, 177_500]), 0);
});
