---
name: web-video
description: Putting someone's own video (a phone .mov, an .mp4 or a shared link) into a website - converting it for the web, a poster image, where the file should live, looking at its frames for framing, and checking it plays in the page. Use when a person attaches or links a video for their site.
---

# Video on a website

You cannot watch the video, but you can measure it, look at still frames and check it plays in the page. Work on a copy outside the app's source; the original never goes into git.

## 1. Get the file

- An attached video: use your tool that copies an attachment into your workspace (in db3 Studio, `attachment_download`), which saves it under `/tmp/attachments/`.
- A shared link: download it in the shell to `/tmp/attachments/`, for example `curl -fL -o /tmp/attachments/clip.mov "<link>"`. A Google Drive file shared with "anyone with the link" downloads from `https://drive.usercontent.google.com/download?id=<FILE_ID>&export=download&confirm=t` (the id is the part after `/d/` in the share link). Dropbox links download with `?dl=1`. If you get an HTML page instead of a video (`file` says HTML), the link is private: ask the person to share it publicly or attach the file.

## 2. Measure it

```sh
ffprobe -v error -show_entries format=duration,size:stream=index,codec_type,codec_name,width,height,r_frame_rate,color_transfer:stream_side_data=rotation -of json /tmp/attachments/clip.mov
```

Note the length, size, orientation (a rotation of -90 or 90 means the phone was held upright; ffmpeg applies it when converting), frame rate, whether there is sound, and HDR (`color_transfer` `arib-std-b67` or `smpte2084`, common on iPhones).

## 3. Decide what the page needs

Ask yourself, and say in your reply what you chose:

- **Background or hero clip** (plays muted on a loop behind text): 5-20 seconds, no sound, 1280-1920 px wide, aim for 2-6 MB.
- **Content video** (people press play, with sound): keep the length, 1920 px wide at most (1080 px for an upright video), with controls.
- **Long video** (over a few minutes, or still over about 50 MB after converting): it belongs on a video host or in the app's file storage, not in the page's code. Tell the person.

## 4. Convert

H.264 MP4 plays everywhere. Always add `-movflags +faststart` so playback starts before the whole file loads.

```sh
mkdir -p /tmp/video
# Content video with sound
ffmpeg -y -i /tmp/attachments/clip.mov -map 0:v:0 -map 0:a:0? -c:v libx264 -preset slow -crf 23 -pix_fmt yuv420p \
  -vf "scale='min(1920,iw)':-2" -c:a aac -b:a 128k -movflags +faststart /tmp/video/clip.mp4
# Muted background loop: a short section, smaller and without sound
ffmpeg -y -ss 3 -t 12 -i /tmp/attachments/clip.mov -an -c:v libx264 -preset slow -crf 27 -pix_fmt yuv420p \
  -vf "scale='min(1600,iw)':-2" -movflags +faststart /tmp/video/hero.mp4
```

- HDR source: add tone mapping at the start of `-vf`, or colours look washed out: `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,` then the scale.
- Too big? Raise `-crf` by 2 (smaller, slightly softer) or lower the width. Check the size with `ls -lh`.
- A WebM copy (`-c:v libvpx-vp9 -crf 33 -b:v 0 -row-mt 1`, Opus audio) is only worth it for large files on busy pages; list it first in `<source>` with the MP4 after.

Poster image, the first thing people see while the video loads (pick a moment that looks good, not a blurry first frame):

```sh
ffmpeg -y -ss 2 -i /tmp/video/clip.mp4 -frames:v 1 -vf "scale='min(1600,iw)':-2" -q:v 3 /tmp/video/clip-poster.jpg
```

## 5. Look at it

Make one contact sheet of frames across the video and look at it with your image tool (keep images small, about 1280 px wide):

```sh
ffmpeg -y -i /tmp/video/clip.mp4 -vf "fps=6/$(ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/video/clip.mp4 | cut -d. -f1),scale=420:-2,tile=3x2" -frames:v 1 -q:v 4 /tmp/video/sheet.jpg
```

Check: is it level and in focus, what is the subject and where is it in the frame, does anything need trimming (a shaky start, someone walking off), and where text could sit without covering the subject. Look at the poster too. Choose `object-position` from where the subject is, so cropping keeps it in view.

## 6. Put the files in place

- **Small enough for the code** (the page's videos together under about 25 MB): copy the MP4 and poster into the app's static files, such as `public/media/` (whatever folder this app serves as-is), with short lowercase names. Commit them with the page.
- **Too big for the code, or the app already keeps media** (an uploads library, a CMS, a db3 media library): use that. In a db3 framework app, keep videos on a storage disk and publish it with `serveStorage` from `@db3.ai/app/storage/fastify`, which answers range requests so the video seeks:

  ```ts
  serveStorage(server, app.storage, { path: '/media', disk: 'media', folder: 'public' });
  ```

  On db3 Cloud, give the environment db3 Storage named like the disk (Cloud's `post_environments_storage_db3` tool, or Add storage in Cloud), then upload the converted file to it: `db3 storage upload /tmp/video/hero.mp4 --app <app> --env <environment> --disk media --path /public/videos/hero.mp4` (resumable, up to 5 GB). Copy it into the development copy's disk too (`/workspace/storage/media/public/videos/hero.mp4` in db3 Studio) so the preview plays it. Each environment has its own storage: upload to every environment that serves the page.
- Never commit the original `.mov`, and never commit files over 50 MB.

## 7. The HTML

```html
<!-- Background loop: muted, so browsers let it autoplay; playsinline stops iPhones opening full screen -->
<video class="hero-video" autoplay muted loop playsinline preload="metadata" poster="/media/hero-poster.jpg" width="1600" height="900" aria-hidden="true">
	<source src="/media/hero.mp4" type="video/mp4">
</video>

<!-- Content video: controls, never autoplay with sound -->
<video controls playsinline preload="metadata" poster="/media/clip-poster.jpg" width="1920" height="1080">
	<source src="/media/clip.mp4" type="video/mp4">
	<track kind="captions" src="/media/clip.en.vtt" srclang="en" label="English">
</video>
```

- Give `width` and `height` (or `aspect-ratio` in CSS) so the page does not jump when it loads. Use `object-fit: cover` with an `object-position` for backgrounds; an upright video in a wide hero crops hard, so check the frames.
- Text over video needs a darkening overlay or a text shadow to stay readable on every frame.
- Respect people who turn motion off: `@media (prefers-reduced-motion: reduce)` hide the background video or pause it and show the poster.
- On phones, consider a smaller file or just the poster for background video.

## 8. Check it plays

The server must answer range requests (Safari needs them): `curl -sI -H 'Range: bytes=0-1' <preview URL>/media/clip.mp4` should say `206` and the right `content-type`.

Then, in the preview with Playwright, at a phone and a desktop size:

```js
const state = await page.locator('video').first().evaluate(async video => {
	video.muted = true;
	await video.play().catch(() => {});
	await new Promise(resolve => setTimeout(resolve, 1500));
	return { canPlay: video.canPlayType('video/mp4; codecs="avc1.640028"'), readyState: video.readyState, time: video.currentTime, error: video.error?.code ?? null, width: video.videoWidth };
});
```

It plays when `error` is null, `readyState` is 2 or more and `time` moved on. Take a screenshot while it plays and look at it: framing, text on top, the poster before play. If `canPlay` is empty, this browser was built without H.264 (open-source Chromium builds often are): that is not a fault in the site, so check the request returned 206 and say the playback check needs a real browser, or test with a WebM copy.

## 9. Tell the person

Say what you made (length, size, where the file lives), the frame you chose for the poster and why, anything you trimmed, and anything they should check on their own phone.
