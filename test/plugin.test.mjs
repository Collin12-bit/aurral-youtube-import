import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import plugin, { parseVideo } from "../plugins/youtube-import/index.js";

const id = "abc123DEF45";
const watch = `https://www.youtube.com/watch?v=${id}`;

test("only single YouTube videos are canonicalized", () => {
  for (const url of [`https://youtu.be/${id}?list=abc`, watch, ...["shorts", "embed", "live"]
    .map((type) => `https://www.youtube.com/${type}/${id}`)]) {
    assert.deepEqual(parseVideo(url), { id, url: watch });
  }
  const music = `https://music.youtube.com/watch?v=${id}`;
  assert.deepEqual(parseVideo(music), { id, url: music });
  for (const url of ["https://youtube.com/playlist?list=abc", `https://youtube.com.example.net/watch?v=${id}`,
    `https://name@youtube.com/watch?v=${id}`, `https://youtube.com:8080/watch?v=${id}`, ""]) {
    assert.throws(() => parseVideo(url), /one YouTube/);
  }
});

test("scheduled imports back off, reconcile completion and preserve manually staged audio", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "aurral-youtube-import-test-"));
  const dataFolder = join(folder, "data");
  const bin = join(folder, "bin");
  await mkdir(dataFolder);
  await mkdir(bin);
  const count = join(folder, "count");
  await writeFile(join(bin, "yt-dlp"), `#!/bin/sh
case "$2" in
  --version) echo 2026.01.01; exit ;;
  --help) echo --js-runtimes; exit ;;
esac
echo 1 >> '${count}'
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then printf fixture > "${"$"}{2%.%(ext)s}.m4a"; break; fi
  shift
done
echo 'Fixture video'
`, { mode: 0o755 });
  await writeFile(join(bin, "ffmpeg"), "#!/bin/sh\necho ffmpeg version fixture\n", { mode: 0o755 });

  const previousPath = process.env.PATH;
  const fetchBefore = globalThis.fetch;
  let status = "failed";
  const lookups = [];
  let imports = 0;
  let importFailure;
  process.env.PATH = bin + ":" + previousPath;
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      imports++;
      assert.match(url, /\/jobs\/job\/import-file$/);
      assert.equal(await readFile(JSON.parse(options.body).path, "utf8"), "fixture");
      if (importFailure) throw importFailure;
      return new Response("<html>Bad Gateway</html>", { status: 502 });
    }
    const route = new URL(url).pathname + new URL(url).search;
    lookups.push(route);
    if (route === "/api/playlists/jobs?status=failed") {
      return Response.json([
        ...(status === "failed" ? [{ id: "job", status, trackName: "Track" }] : []),
        { id: "unmonitored", status: "failed", monitored: false },
        { id: "upgrade", status: "failed", upgradeForJobId: "job" },
      ]);
    }
    assert.doesNotMatch(route, /\?status=/);
    if (route === "/api/playlists/jobs/unknown%2Fjob/files") {
      return Response.json({ error: "Track not found" }, { status: 404 });
    }
    if (route === "/api/playlists/jobs/proxy/files") {
      return new Response("<html>Not found</html>", { status: 404 });
    }
    if (route === "/api/playlists/jobs/changed-route/files") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    if (["unavailable", "unmonitored", "upgrade"].some((job) => route === `/api/playlists/jobs/${job}/files`)) {
      return Response.json({ paths: [] });
    }
    assert.equal(route, "/api/playlists/jobs/job/files");
    return Response.json({ paths: status === "done" ? ["/music/Artist/Album/01 Track.m4a"] : [] });
  };
  t.after(async () => {
    process.env.PATH = previousPath;
    globalThis.fetch = fetchBefore;
    await rm(folder, { recursive: true, force: true });
  });

  const input = { dataFolder, settings: { url: watch, downloadOnSchedule: true },
    api: { url: "https://aurral.example/api", key: "fixture" } };
  const importsDirectory = join(dataFolder, "imports");
  const statusFile = join(dataFolder, "last-status.json");
  await writeFile(importsDirectory, "fixture: cleanup cannot read this as a directory");
  await writeFile(statusFile, "{broken");
  assert.match((await plugin.test(input)).message, /saved video URL is valid/);
  await plugin.scheduled(input);
  await rm(importsDirectory);
  const manual = join(dataFolder, "downloads");
  const [file] = await readdir(manual);
  assert.equal(await readFile(join(manual, file), "utf8"), "fixture");

  const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60_000);
  await utimes(join(manual, file), sixDaysAgo, sixDaysAgo);
  await plugin.actions.downloadAudio(input);
  assert.ok((await stat(join(manual, file))).mtimeMs > sixDaysAgo.getTime());

  const pending = { ...input, settings: { ...input.settings, jobId: "job" } };
  for (const [jobId, message] of [
    ["unknown/job", /That job ID doesn't exist/],
    ["proxy", /Aurral answered HTTP 404/],
    ["changed-route", /^Error: Not found$/],
    ["unmonitored", /That track is unmonitored/],
    ["upgrade", /That job is a quality upgrade/],
    ["unavailable", /That track isn't in Wanted → Missing right now/],
  ]) {
    await assert.rejects(plugin.actions.downloadAudio({
      ...input, settings: { ...input.settings, jobId },
    }), message);
  }
  assert.equal(await readFile(count, "utf8"), "1\n");

  await plugin.scheduled(pending);
  assert.equal(imports, 1);
  await assert.rejects(plugin.test(pending), /HTTP 502.*Next retry/);
  await plugin.scheduled(pending);
  assert.equal(imports, 1);
  assert.equal((await readdir(join(dataFolder, "imports"))).length, 1);

  importFailure = new DOMException("operation aborted", "TimeoutError");
  await assert.rejects(plugin.actions.downloadAudio(pending), /Aurral did not respond in time.*Check the track/);
  importFailure = new TypeError("fetch failed");
  await assert.rejects(plugin.actions.downloadAudio(pending), /Could not reach Aurral.*Check the track/);

  status = "done";
  const beforeTest = lookups.length;
  const filled = { ...pending, settings: { ...pending.settings, url: watch.replace(id, "xyz123DEF45") } };
  assert.match((await plugin.test(filled)).message, /already filled this track/);
  assert.deepEqual(lookups.slice(beforeTest), [
    "/api/playlists/jobs?status=failed", "/api/playlists/jobs/job/files",
  ]);
  assert.equal((await plugin.actions.downloadFromAlbum({
    ...pending, album: { title: "Different album", artist: "Different artist" },
  })).message, "Aurral already filled job job.");
  assert.deepEqual(await readdir(join(dataFolder, "imports")), []);
  assert.equal(await readFile(join(manual, file), "utf8"), "fixture");
  assert.equal(await readFile(count, "utf8"), "1\n");
  assert.match((await plugin.test(pending)).message, /already filled job job/);

  const old = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  await utimes(join(manual, file), old, old);
  await writeFile(join(manual, "unrelated.m4a"), "keep");
  await utimes(join(manual, "unrelated.m4a"), old, old);
  const staleImport = join(importsDirectory, "a".repeat(64));
  const staleTemp = join(dataFolder, "youtube-a1B2c3");
  const unrelated = join(dataFolder, "youtube-personal");
  for (const directory of [staleImport, staleTemp, unrelated]) {
    await mkdir(directory);
    await writeFile(join(directory, "partial"), "fixture");
    await utimes(directory, old, old);
  }
  await plugin.scheduled({ ...input, settings: {} });
  await assert.rejects(stat(staleTemp), { code: "ENOENT" });
  assert.deepEqual(await readdir(importsDirectory), []);
  assert.ok((await stat(unrelated)).isDirectory());
  assert.deepEqual(await readdir(manual), ["unrelated.m4a"]);
});

test("legacy receipts migrate and a failed status write preserves the original error", async (t) => {
  const dataFolder = await mkdtemp(join(tmpdir(), "aurral-youtube-receipts-"));
  t.after(() => rm(dataFolder, { recursive: true, force: true }));
  const importKey = JSON.stringify(["job", id]);
  const statusFile = join(dataFolder, "last-status.json");
  await writeFile(join(dataFolder, "last-import"), importKey);
  await writeFile(join(dataFolder, "last-download"), id);
  const settings = { url: watch, jobId: "job", downloadOnSchedule: true };

  await mkdir(statusFile);
  await assert.rejects(
    plugin.actions.downloadAudio({ dataFolder, settings: { url: "https://example.org/video" } }),
    /Enter a link to one YouTube/,
  );
  assert.equal(await readFile(join(dataFolder, "last-import"), "utf8"), importKey);
  assert.equal(await readFile(join(dataFolder, "last-download"), "utf8"), id);
  await rm(statusFile, { recursive: true });
  await plugin.scheduled({ dataFolder, settings });
  const saved = JSON.parse(await readFile(statusFile, "utf8"));
  assert.deepEqual(saved.completed, { importJob: importKey, download: id });
  assert.equal(saved.key, importKey);
  assert.match(saved.message, /already been completed/);

  await assert.rejects(stat(join(dataFolder, "last-import")), { code: "ENOENT" });
  await assert.rejects(stat(join(dataFolder, "last-download")), { code: "ENOENT" });
});
