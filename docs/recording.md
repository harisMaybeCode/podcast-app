# Recording guide

[Run the studio](../README.md#run-locally) · [Host a remote studio](../deploy/README.md) · [Customize the design](../BRANDING.md)

A **room** is where the host and guest meet. Each start and finish creates a **take** in that room. **Recordings** groups all takes and exports from one room into a **project**. Create a new room for each episode you want to manage separately.

## Record remotely

Use the [self-hosted package](../deploy/README.md) for a public HTTPS guest link. It needs one reachable Linux server with persistent storage, a hostname, HTTPS and a relay for networks where direct connections fail. No paid conferencing API is required. The server hosts the app, coordinates the call, can relay live media and receives the original files. Keep both browsers open until the host sees the upload confirmations. Local mode includes a **Copy Mac-only test link** button to try both seats on the same Mac in separate Chrome profiles.

1. In Chrome, choose **Are you the host? Sign in**. Enter your name and password. Inside the studio, choose **Remote** or **In person**. The session title is optional. You can also use **Edit session title** in the room.
2. For a remote interview, give your guest the main studio address. They enter their name and click **Join as guest**. Choose **Let in** next to their name. You can also choose **Open room** and then **Copy guest link**. Anyone with that private invitation can join directly. End the session to revoke it. Pending transfers can still finish.
3. Both people allow camera and microphone access. The call uses a reduced video stream. Each browser saves its own original. Confirm both recording indicators and clap once after the countdown as a sync reference. Only the host can start, pause, resume or finish the take. **Pause recording** keeps the live call connected. Wait for both indicators to show **Paused**. Guests can always use **Leave room** to switch off their camera and microphone. The hosted upload continues in the open tab.
4. Click **Finish recording**, then keep both tabs open until the host sees **Both recordings verified**. The server checks the uploaded pieces and file sizes. If the guest left early, their video ends sooner. Check each video and audio track using **Recordings**, which groups the originals by take.

Refreshing the same tab restores a pending guest request, a valid host sign-in or a seat in an open room. The studio checks the room before reconnecting. If devices were off or are unavailable, click **Enable camera & mic** when ready. Leaving, ending a session or signing out clears the corresponding rejoin state.

**A page reload interrupts capture on that device.** Keep the tab open so any pieces saved to browser storage can upload. The last seconds may be missing. The host should finish the open take, check the interrupted file, then start a new take once both devices are ready. A guest refreshing cannot end the host's recording.

### Switch headphones or speakers

Both people in a remote room can use **Audio output** under the preview, including during a take. The choice controls where you hear the other person. Your microphone, camera and recording continue unchanged. Choose **System default** to follow your device’s audio settings. If the browser only offers the default, switch outputs in your device’s sound settings.

### Follow both uploads

After **Finish recording**, the host sees a separate line for each person under **Finishing uploads**. Guests see their own progress below the preview on a phone or in the sidebar on a computer. Once enough data arrives, the studio estimates the time left from recent transfers. The estimate changes as upload speeds change. If a browser stops sending data, the estimate clears until progress resumes.

Each new hosted recording can send up to two parts at once during capture and three afterward. Parallel uploads reduce the time spent waiting for individual confirmations. Your upload bandwidth still limits the transfer speed. The temporary Mac phone link and older backups transfer one part at a time.

At 100%, keep the tabs open for the final check. Wait for **Both recordings verified** on the host screen. Use **Retry upload** if a transfer stalls.

### Where the files go

1. During a remote call, [the WebRTC connection](../public/call.js) carries a smaller live picture and audio between participants. The TURN relay can carry that call when the browsers cannot connect directly.
2. At the same time, [the browser recorder](../public/recorder.js) captures the original device stream and saves it in pieces on that person's device. A blurry call preview can still produce a sharp original.
3. Each browser uploads its own pieces to your hosted studio. [The storage service](../storage.js) checks the SHA-256 hash of each piece and verifies the expected part count and byte total before marking a file complete. Verification confirms receipt. Listen to the result to check the microphone, timing and final words.
4. When you request an export, [the export queue](../exports.js) feeds the saved originals to [FFmpeg](../render.js) on your server. You can close the Recordings panel while it works.

## Close a room

| Control | What happens |
| --- | --- |
| **Pause recording** | The take pauses and the live call stays connected. Resume to continue the same files. |
| **Finish recording** | The take ends. The room stays open for another take and uploads continue. |
| **Leave room** | Your device disconnects. Other people can remain in the room. A guest who leaves during a take stops their own capture. |
| **End session** | The host closes the room for both people and revokes its guest link. Recordings stay available. Pending hosted uploads can finish. |

If you already left, sign in as host, open **Recordings**, expand the old project and choose **Open session → End session**. The **Open session** button is available when you are outside a room. Reopening can request camera and microphone access.

A new room has its own invitation. Guests who refresh an older room can return to it while it is still open. To join a different session, open the new invitation or the main studio address in a fresh tab.

## Record in person

With one camera and a shared microphone, choose **In person**, select your devices and make a short test. Both voices will be in the same soundtrack. For separate tracks, follow the Vocaster steps below on the Mac connected to the interface.

1. Plug the Vocaster Two into the Mac and connect both XLR microphones. Choose **In person** and **Enable camera & mic**. Under the preview, choose the camera and the Vocaster microphone mix. Use headphones. The microphone meter should move when you speak.
2. Enter a session title and press **Set up recording**. Check **Separate Vocaster Two WAVs**. If the interface is missing, reconnect it and select **Check again**. Without this option, the video has only the selected browser input.
3. Start a test take. The Mac may prompt for microphone permission separately from Chrome. The WAVs start during the countdown. Clap once on camera, speak into each microphone in turn and check both meters. Stop and listen to all three files in **Recordings** before committing to a full interview.
4. Save the finished files to another drive. The browser and studio copies share the same physical disk in local mode. The WAVs only live on the Mac.

**Mute host** and **Mute guest** work independently before and during a take with **Separate Vocaster Two WAVs** enabled. Muting writes silence to that one WAV and removes its signal from the video's mono mix. Both tracks keep running in sync. The buttons retain their settings between takes in the same room. The hardware headphone mix is independent. A nearby voice can still reach the other open microphone.

The in-person video uses a live mix of both WAV inputs with a short audio buffer. Check the clap for lip sync, especially on a wireless camera. If the mix is interrupted, the app warns you and keeps the separate WAVs recording while the device is available. The video never substitutes another browser microphone.

The [Mac helper](../mac/README.md) records host and guest on inputs 5 and 6 at 48 kHz, 24-bit. The camera file is WebM with Opus audio. The live preview is mirrored for you. The recording uses the original camera orientation.

## Phone guests and 4K

A phone guest opens the HTTPS invitation from the temporary test or the hosted studio. Use a recent Chrome on Android or Safari 18.4 or newer on iPhone. The studio checks that the browser can create a WebM recorder before joining. Keep the tab visible and the phone unlocked until the upload finishes. Test camera, sound and a short download on the actual device. Safari's WebM support is described at [https://webkit.org/blog/16574/](https://webkit.org/blog/16574/).

Select **4K · 2160p** to request 3840 × 2160 explicitly. Check the preview and the other participant's camera readout. A warning identifies a lower fallback. The Mac can receive fewer formats via an iPhone webcam connection than the iPhone's own Camera app supports. For a camera check, select the iPhone in Chrome on the Mac and read the format shown after the picture returns. For a separate phone guest, the browser on the phone negotiates its own format.

## Test with your phone

1. On the Mac choose **Remote** and **Enable camera & mic**. If your iPhone normally supplies video through Continuity Camera, select **MacBook Pro Camera** on the Mac to free the iPhone. Use headphones to prevent feedback. Choose **Create room** and then **Test on phone**.
2. Scan the QR code with the iPhone and open the invitation in Safari. The guest page may take 20 seconds or longer to load. Enter your name, read the recording notice and tap **Join as guest**. Allow camera and mic access. Check the actual resolution on the preview. For a first test, 720p is enough.
3. Start a brief take from the Mac. Stop and keep both pages open until the phone says **Upload complete**. Check the two videos under **Recordings** on the Mac. Press **Stop phone link** when done. **Copy Mac-only test link** is for a second browser profile on this Mac.
4. If disconnected, keep both tabs open and rejoin the same room and link to retry. If the link expires, use **Recordings → Save copy** on the phone in the original tab before closing it. A new QR code opens a different site that cannot access the old browser storage.

Only **Test on phone** starts the temporary HTTPS service. The Mac uses the built-in SSH client and a separate guest-only listener for that room. The free service at [https://localhost.run/docs/free-tier](https://localhost.run/docs/free-tier) provides the page and call setup. It can rotate the address, slow down or disconnect. Keep the link private. The host library and local microphone controls are unavailable on that address. The phone transfers the recording directly to the host browser over WebRTC. The Mac verifies each part and saves it before the phone marks it uploaded. The original does not use the test service for file uploads.

Use this for short, non-sensitive tests. Stay on the same Wi-Fi for the simplest setup. The temporary mode has no relay for restrictive networks. The link closes when you stop it, end the session or quit the local server. If both people leave, the link expires after about 30 idle minutes. Keep the Mac awake, stay in the same room and keep Safari visible during capture and transfer.

## Export and manage a project

As host, open **Recordings**, expand a project and choose **Audio & video exports** under a take. Click **Prepare** for the files you want, then **Download** when ready. The hosted container includes FFmpeg. For local exports install FFmpeg on the Mac.

![Export choices for a remote take, with individual audio, mixed audio and two video resolutions](exports.png)

- **WAV** extracts 48 kHz audio from a camera file. For remote interviews, each person has their own file. For a shared camera, this is its soundtrack. The separate Vocaster recordings remain available when captured.
- **MP3** mixes the voices into one 192 kbps file, about 43 MB for 30 minutes.
- **MP4** combines the audio with side-by-side remote cameras, or a single in-person camera, on a 1080p or 4K canvas. A larger canvas cannot add missing camera detail. Check sync against the original clap. Start times are estimates and there is no drift correction.

Preparing an export uses extra disk space once. Repeat downloads reuse the same file. **Clear** removes just that export. There is no timed cleanup of originals or finished exports. The setup screen and Recordings show free disk space and warn when the remaining capacity is low.

**Delete project** requires confirmation. Leave or end the room and finish uploads and exports first. Review the project name, size and any incomplete uploads. Deleting permanently removes all takes, originals, separate microphone files and exports for that project from the studio, plus synced copies in this browser. Downloaded files, backups and copies on other devices are outside its scope.

## Recover a take

For a previous hosted guest upload, open `/recover` on the same studio site in the same browser profile. Recovery starts without a camera or microphone request. **Retry** restarts a stalled transfer. An unreadable piece is reported by number and the app still sends other readable pieces in their original positions. A recording with gaps stays incomplete. If the browser no longer has the missing data, retries cannot recreate it.

For a hosted room, if the live connection drops, **keep recording locally**. The browser retries interrupted uploads. If the tab closed, reopen the exact same site in the same browser profile. Guests can use the original invite link. Background retries start when the app opens, even if the room has ended. Use **Recordings → Save copy** for a local export. Never clear browser data, use private browsing or switch devices during recovery.

Remote takes survive a studio process restart when the room files and key remain intact. Keep both tabs open. If the live call still works you can keep talking. If you stop as host while disconnected, your own recording ends immediately. The guest may keep recording until the host tab reconnects and delivers the stop. The guest can choose **Leave room** at any time. If both tabs were closed during a take, rejoin as host and choose **Finish recording** to clear it before starting a new one. Rejoining never starts a fresh recording automatically.

The deployment uses a single server to admit guests, start a take and relay calls on restrictive networks. See the [server guide](../deploy/README.md) for backups, downloads and recovery.

Each browser requests a durable write about once a second. A crash can lose the last uncommitted media. Recovered files can be truncated. A full disk can stop capture. If the app warns that the last seconds are only in memory, use **Save now** before closing that tab. Keep the original until the downloaded video and audio have been checked. The Mac service stores recordings and private room keys under `~/Movies/GAH Studio`. Use the library to download a complete file. Individual upload parts do not play on their own.

## Storage

**Best available** requests up to 3840 × 2160 at 30 fps. The preview shows the actual device setting. Hardware, light, browser and encoder performance affect delivered quality. Video targets vary with dimensions and frame rate. At 30 fps, budget about 20.2 GB per person per hour at 4K or 5.1 GB at 1080p. A 20 GB file takes roughly 2 hours 15 minutes on a 20 Mbps uplink, including any time spent uploading during the take. The browser retains its copy until removed or evicted. The two optional WAVs together add about 1 GB per hour.

A fresh room allows 80 GiB of video by default, shared across participants and takes. That is about two hours of two-person 4K at the target rate. Increase storage and the configured limit before longer interviews. Check actual disk space before recording. See the [backup and cleanup instructions](../deploy/README.md).

In a hosted room, the host sees the server space remaining after its disk reserve and the smaller amount available to this room. The estimate assumes 4K at 30 fps. It refreshes every 20 seconds and after a completed upload. Unsent media still needs space. Allow a margin for the actual bitrate, other sessions and upload delays.

## Development and verification

Requires Node.js 22 or later. For the Mac helper use macOS 15 or later with Swift 6. The test tools use desktop Chrome, FFmpeg and Python 3. Run the commands below from the repository root. The Swift build and Mac tests require macOS.

```sh
npm ci
./mac/build.sh
npm test
npm run test:mac
npm run test:vault
npm run test:recover
npm run test:mix
npm run test:mutes
npm run test:4k
npm run test:direct
npm run test:welcome
npm run test:reload
npm run test:exports
GAH_E2E_ISOLATED=1 npm run e2e
```

The optional `npm run test:phone` opens a temporary public URL to an isolated guest page, uses two simulated cameras and removes its disposable server and data on exit. The other tests use no public tunnel. The direct transfer test forces a failed write, verifies retry, checks the guest never uploads recordings over HTTP and compares the SHA-256 of the download to the original browser recording.

All automated recordings use generated signals. The browser tests exercise two separate profiles, invitation access, recording control, network interruption, reconnect, download, decoding, storage failure, a forced renderer crash, synthetic 4K download and an emulated phone guest. Separate synthetic input tones verify the two mute buttons across both WAVs and the video soundtrack. Rehearse a sustained interview with the actual microphones, cameras and guest network before production use.

[Back to the README](../README.md)
