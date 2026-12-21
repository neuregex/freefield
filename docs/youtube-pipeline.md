# A YouTube Shorts pipeline fed by ComfyUI clips

This is one working setup for a faceless YouTube channel: vertical clips rendered elsewhere,
narrated in Brazilian Portuguese, cut into 20-second Shorts and uploaded with the YouTube Data
API. Freefield fits in at the start — any app in the studio (Speak, Cinema Studio, Image to
Video) can produce the raw shots — but the pipeline itself is a separate set of Python scripts
and a Remotion project. Nothing here runs inside the studio.

The order is always: **render → narrate → cut → upload**, and each step has a check that fails
loudly instead of shipping a broken video.

## 1. Render the visuals

The source is a Remotion project that outputs `1080x1920`, 30 fps, 60-second MP4s, one per
script, into `meu-video/out/video-XX.mp4`. Slides change at fixed timestamps that the script
drives.

The failure this pipeline was built around: **those files have no audio track at all.** They
are a single h264 video stream. YouTube accepts them and the upload succeeds, so nothing warns
you until the views are bad. Before uploading anything, check for an audio stream:

```sh
ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 video-01.mp4
```

Empty output means silent. A video on the channel cannot get its audio replaced later — the
only fix is a new upload and marking the old one `unlisted`.

## 2. Narrate at the slide timestamps

Narration is spoken per segment and mixed onto the silent render, not recorded as one
continuous take. Each segment carries a start time that matches the slide it talks about, so
the voice stays in sync when a slide changes early or late.

The voice is the Windows SAPI voice **Microsoft Daniel** (pt-BR) driven through PowerShell
`System.Speech`, one WAV per segment. That choice is intentional on a Windows machine with no
network access to TTS services: `edge-tts` fails here because `speech.platform.bing.com` is
unreachable, and the ElevenLabs client was not installed. Any TTS that can write one file per
segment drops into the same slot.

A segment must finish before the next one starts. The script's rule of thumb is roughly
10 characters per second of speech, and it checks the real duration of every generated WAV
against the next start time, printing a warning like:

```
[AVISO] 07: segmento em 15s dura 7.4s e invade 22s
```

Mix with ffmpeg: delay each WAV to its timestamp, mix without normalisation, then pad and trim
to the exact video length:

```
[0:a]adelay=15000|15000,volume=1.0[a0]; ... ;
[a0][a1]...amix=inputs=N:normalize=0:dropout_transition=0[mix];
[mix]apad=whole_dur=60.0,atrim=0:60.0[out]
```

The audio is encoded as AAC 160k and muxed back with the picture copied untouched:

```
ffmpeg -i video-07.mp4 -i narracao-07.m4a \
  -map 0:v -map 1:a -c:v copy -c:a aac -b:a 160k -shortest video-07-narrado.mp4
```

## 3. Cut the Shorts

A Short is the same mix over a shorter window. The durations and segment lists live in a
small table, one entry per Short — real values from this project include 20.0 s and 22.0 s
cuts. The cut keeps the vertical framing and muxes the Short's own narration the same way.

Publishing cadence matters more than volume here: one Short per day, each pointing back to the
full video it came from.

## 4. Upload

The uploader is Python with the YouTube Data API v3 and the installed-app OAuth flow. Metadata
comes from a `metadata.json` keyed by video number, with `title`, `description`, `tags`,
`category_id` and `privacy_status`. Descriptions open with the hook, list the tools with links,
carry timestamps and end with hashtags and the channel link.

Three problems were real and are worth repeating:

- **An expired token with a dead refresh token** used to crash the upload. The fix is to try the
  refresh, and on any exception fall back to a fresh OAuth login, printing the authorization
  URL instead of opening a browser automatically (`open_browser=False`), which works from a
  terminal without a desktop session.
- **The Windows console is cp1252** and cannot print emoji or accents, so a `print` aborted the
  upload. Reconfiguring `stdout`/`stderr` to UTF-8 with `errors="replace"` fixes it.
- **`uploadLimitExceeded`** is a per-account daily upload cap, not an API quota and not a token
  problem. Once it appears, no code change helps; wait for the day to roll over.

Thumbnails are uploaded with `thumbnails().set` right after the video, and a separate mode
finds an already published video by its exact title so a thumbnail can be replaced without a
re-upload.

Shorts are uploaded with `defaultLanguage` and `defaultAudioLanguage` set to `pt`, `#Shorts`
in the title, and the full video linked in the description. The previous silent version of
every re-uploaded video is set to `unlisted` with `videos().update` — kept, not deleted, so
links and comments do not break.

## 5. Checklist before a run

- `ffprobe` shows an audio stream in the file that is about to be uploaded.
- Every narration segment fits before the next timestamp (no `[AVISO]` lines).
- Title under 100 characters, description under 5000, tags within the API's limit.
- The Short's title contains `#Shorts` and its description links the parent video.
- The old version of the video is switched to `unlisted` in the same run.
