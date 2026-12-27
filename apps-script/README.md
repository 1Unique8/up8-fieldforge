# FieldForge → Google Drive video upload (setup, about 3 minutes)

FieldForge is a static web page, so it cannot (and should not) hold a Google password or key.
Instead you run a tiny **Google Apps Script web app inside your own Google account**. The app
sends each clip to it in small pieces, and the script writes the file into your Drive *as you*.
Nothing secret is in this repository or in the page.

## Switch it on

1. Open <https://script.google.com> signed in as the Google account that owns the Drive folders → **New project**.
2. Delete the sample code, paste in the whole of [`Code.gs`](Code.gs), and press **Save**.
3. **Deploy → New deployment →** gear icon → **Web app**:
   - **Execute as:** *Me*
   - **Who has access:** *Anyone*
   - Press **Deploy**.
4. Press **Authorize access**, choose your account. Google warns *"Google hasn't verified this app"*: that is
   your own script. Choose **Advanced → Go to (project name) (unsafe) → Allow** (it needs Drive and "connect to an external service").
5. Copy the **Web app URL** (it ends in `/exec`).
6. In FieldForge open **Export & Labels → Videos to Google Drive**, paste the URL, tap **Test connection**.
   It should say *Connected ✓ Videos will go to "UP8 Specimen Photos + Vids" in your Drive.*

That is all. Clips saved from now on upload by themselves. For clips saved earlier, tap
**Upload queued videos now** (or **Send video to Drive** on a ledger entry).

### Optional hardening
Anyone who has the URL could upload videos into your Drive, so keep it private. To require a password as well:
in the Apps Script editor open **Project Settings → Script Properties → Add**, name `UPLOAD_TOKEN`, value any
secret phrase, then type the same phrase into **Upload token** in FieldForge. The script compares that token in
constant time, accepts only UUID upload ids, and does not return raw Drive or exception details in error replies.
FieldForge only accepts an `https://` Apps Script URL that ends in `/exec`.

### If you change `Code.gs` later
**Deploy → Manage deployments → ✏ edit → Version: New version → Deploy.** (The `/exec` URL stays the same.)

## Where files go
```
01_Intake_Media / UP8 Specimen Photos + Vids / <Rock ID> / <Rock ID>_video_<short id>.mp4|webm|mov
01_Intake_Media / UP8 Specimen Photos + Vids / _Videos (no Rock ID yet) / <locality> / NOID-<locality>_video_<short id>.…
```
The existing `01_Intake_Media › UP8 Specimen Photos + Vids` folder is found wherever it is in your Drive.
If it does not exist, it is created at the top of My Drive. To point somewhere else, add the Script Property
`ROOT_FOLDER_ID` = the ID of any folder (the last part of its Drive URL).

## Limits
| | |
|---|---|
| In-app recording | up to **30 s**, rear camera, ~720p at about 2.5 Mbps video, so roughly **10 MB** per 30 s (MP4 on iPhone/Safari, WebM on Chrome/Android) |
| Largest clip uploaded | **150 MB** (bigger clips stay on the device only and show "Not uploaded") |
| Warn on file picker | files over 50 MB ask for confirmation (existing behaviour) |
| Chunk size | 2 MiB per request, so a 10 MB clip is 5 requests; it resumes where it stopped after a dropped connection, a reload, or being offline |
| Apps Script quotas | free Google accounts: ~20,000 URL-fetch calls/day and 90 min/day script runtime. A 10 MB clip uses about 10 calls and a few seconds, so this is not a practical limit |

## What the app does
- Saving a specimen with a clip queues it; the upload runs in the background, one clip at a time, and the ledger shows
  *Queued for Drive / Uploading to Drive… n% / ✓ On Google Drive (Open in Drive) / Upload failed (Retry) / Not uploaded*.
- Offline or flaky connection: it waits, retries with back-off, and continues from the last confirmed byte.
- Sending the same specimen twice does not create a duplicate file.
- Exports (JSON, Sheets webhook) are unchanged except two new columns appended at the end: `videoDriveId` and
  `videoUploadStatus` (`done`, `queued`, `uploading`, `failed`, `skipped`, `not-uploaded`). The existing `videoUrl`
  column now holds the Drive link once the upload is done.
