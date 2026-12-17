# Growth After Headcount recording studio

Record a two-person interview in a browser. Each participant records locally at up to 4K while a smaller video stream carries the conversation. The host can download the two original files independently for editing.

- **Remote interviews** use a private [self-hosted studio](deploy/README.md) with a permanent HTTPS address. Guests can join with just their name. The host chooses **Sign in** below the guest form.
- **In-person interviews** use the Mac app for separate Vocaster Two inputs. With Node.js 22 or later, Chrome and the Swift compiler installed, double-click **Open Studio.command**. It opens [http://127.0.0.1:4197/](http://127.0.0.1:4197/) in Chrome. Keep the Terminal window open until the session and uploads finish. Only this Mac can open that address.

## Record in person

1. Plug the Vocaster Two into the Mac and connect both XLR microphones. Choose **In person** and **Enable camera & mic**. Under the preview, choose the camera and the Vocaster microphone mix. Use headphones. The microphone meter should move when you speak.
2. Enter a session title and press **Set up recording**. Check **Separate Vocaster Two WAVs**. If the interface is missing, reconnect it and select **Check again**. Without this option, the video has only the selected browser input.
3. Start a test take. The Mac may prompt for microphone permission separately from Chrome. The WAVs start during the countdown. Clap once on camera, speak into each microphone in turn and check both meters. Stop and listen to all three files in **Recordings** before committing to a full interview.
4. Save the finished files to another drive. The browser and studio copies share the same physical disk in local mode. The WAVs only live on the Mac.

**Mute host** and **Mute guest** work independently before and during a take with **Separate Vocaster Two WAVs** enabled. Muting writes silence to that one WAV and removes its signal from the video's mono mix. Both tracks keep running in sync. The buttons retain their settings between takes in the same room. The hardware headphone mix is independent. A nearby voice can still reach the other open microphone.

The in-person video uses a live mix of both WAV inputs with a short audio buffer. Check the clap for lip sync, especially on a wireless camera. If the mix is interrupted, the app warns you and keeps the separate WAVs recording while the device is available. The video never substitutes another browser microphone.

The [Mac helper](mac/README.md) records host and guest on inputs 5 and 6 at 48 kHz, 24-bit. The camera file is WebM with Opus audio. The live preview is mirrored for you. The recording uses the original camera orientation.

## Test with your phone

1. On the Mac choose **Remote** and **Enable camera & mic**. If your iPhone normally supplies video through Continuity Camera, select **MacBook Pro Camera** on the Mac to free the iPhone. Use headphones to prevent feedback. Choose **Create room** and then **Test on phone**.
2. Scan the QR code with the iPhone and open the invitation in Safari. The guest page may take 20 seconds or longer to load. Enter your name, read the recording notice and tap **Join as guest**. Allow camera and mic access. Check the actual resolution on the preview. For a first test, 720p is enough.
3. Start a brief take from the Mac. Stop and keep both pages open until the phone says **Upload complete**. Check the two videos under **Recordings** on the Mac. Press **Stop phone link** when done. **Copy Mac-only test link** is for a second browser profile on this Mac.
4. If disconnected, keep both tabs open and rejoin the same room and link to retry. If the link expires, use **Recordings → Save copy** on the phone in the original tab before closing it. A new QR code opens a different site that cannot access the old browser storage.

Only **Test on phone** starts the temporary HTTPS service. The Mac uses the built-in SSH client and a separate guest-only listener for that room. The free service at [https://localhost.run/docs/free-tier](https://localhost.run/docs/free-tier) provides the page and call setup. It can rotate the address, slow down or disconnect. Keep the link private. The host library and local microphone controls are unavailable on that address. The phone transfers the recording directly to the host browser over WebRTC. The Mac verifies each part and saves it before the phone marks it uploaded. The original does not use the test service for file uploads.

Use this for short, non-sensitive tests. Stay on the same Wi-Fi for the simplest setup. The temporary mode has no relay for restrictive networks. The link closes when you stop it, end the session or quit the local server. If both people leave, the link expires after about 30 idle minutes. Keep the Mac awake, stay in the same room and keep Safari visible during capture and transfer.

## Record remotely

Use the [self-hosted package](deploy/README.md) for a public HTTPS guest link. It needs one reachable Linux server with persistent storage, a hostname, HTTPS and a relay for networks where direct connections fail. No paid conferencing API is required. The server hosts the app, coordinates the call, can relay live media and receives the original files. The host can close the laptop after the take while a guest finishes uploading. Local mode includes a **Copy Mac-only test link** button to try both seats on the same Mac in separate Chrome profiles.

1. In Chrome, choose **Are you the host? Sign in**. Enter your name and password. Inside the studio, choose **Remote** or **In person**. The session title is optional. You can also use **Edit session title** in the room.
2. For a remote interview, give your guest the main studio address. They enter their name and click **Join as guest**. Choose **Let in** next to their name. You can also choose **Open room** and then **Copy guest link**. Anyone with that private invitation can join directly. End the session to revoke it. Pending transfers can still finish.
3. Both people allow camera and microphone access. The call uses a reduced video stream. Each browser saves its own original. Confirm both recording indicators and clap once after the countdown as a sync reference. Only the host can start, pause, resume or finish the take. **Pause recording** keeps the live call connected. Wait for both indicators to show **Paused**. Guests can always use **Leave room** to switch off their camera and microphone. The hosted upload continues in the open tab.
4. Click **Finish recording**, then keep both tabs open until the host sees **Both recordings verified**. The server checks the uploaded pieces and file sizes. If the guest left early, their video ends sooner. Check each video and audio track using **Recordings**. **Recordings** groups separate WebM files by take. Start offsets are estimates for editing. There is no automatic timeline assembly or drift correction.

### Phone guests and 4K

A phone guest opens the HTTPS invitation from the temporary test or the hosted studio. Use a recent Chrome on Android or Safari 18.4 or newer on iPhone. The studio checks that the browser can create a WebM recorder before joining. Keep the tab visible and the phone unlocked until the upload finishes. Test camera, sound and a short download on the actual device. Safari's WebM support is described at [https://webkit.org/blog/16574/](https://webkit.org/blog/16574/).

Select **4K · 2160p** to request 3840 × 2160 explicitly. Check the preview and the other participant's camera readout. A warning identifies a lower fallback. The Mac can receive fewer formats via an iPhone webcam connection than the iPhone's own Camera app supports. For a camera check, select the iPhone in Chrome on the Mac and read the format shown after the picture returns. For a separate phone guest, the browser on the phone negotiates its own format.

### Recover a take

For a previous hosted guest upload, open `/recover` on the same studio site in the same browser profile. Recovery starts without a camera or microphone request. **Retry** restarts a stalled transfer. An unreadable piece is reported by number and the app still sends other readable pieces in their original positions. A recording with gaps stays incomplete. If the browser no longer has the missing data, retries cannot recreate it.

For a hosted room, if the live connection drops, **keep recording locally**. The browser retries interrupted uploads. If the tab closed, reopen the exact same site in the same browser profile. Guests can use the original invite link. Background retries start when the app opens, even if the room has ended. Use **Recordings → Save copy** for a local export. Never clear browser data, use private browsing or switch devices during recovery.

Remote takes survive a studio process restart when the room files and key remain intact. Keep both tabs open. If the live call still works you can keep talking. If you stop as host while disconnected, your own recording ends immediately. The guest may keep recording until the host tab reconnects and delivers the stop. The guest can choose **Leave room** at any time. If both tabs were closed during a take, rejoin as host and choose **Finish recording** to clear it before starting a new one. Rejoining never starts a fresh recording automatically.

The deployment uses a single server to admit guests, start a take and relay calls on restrictive networks. See the [server guide](deploy/README.md) for backups, downloads and recovery.

Each browser requests a durable write about once a second. A crash can lose the last uncommitted media. Recovered files can be truncated. A full disk can stop capture. If the app warns that the last seconds are only in memory, use **Save now** before closing that tab. Keep the original until the downloaded video and audio have been checked. The Mac service stores recordings and private room keys under `~/Movies/GAH Studio`. Use the library to download a complete file. Individual upload parts do not play on their own.

### Storage

**Best available** requests up to 3840 × 2160 at 30 fps. The preview shows the actual device setting. Hardware, light, browser and encoder performance affect delivered quality. Video targets vary with dimensions and frame rate. At 30 fps, budget about 20.2 GB per person per hour at 4K or 5.1 GB at 1080p. A 20 GB file takes roughly 2 hours 15 minutes on a 20 Mbps uplink, including any time spent uploading during the take. The browser retains its copy until removed or evicted. The two optional WAVs together add about 1 GB per hour.

A fresh room allows 80 GiB of video by default, shared across participants and takes. That is about two hours of two-person 4K at the target rate. Increase storage and the configured limit before longer interviews. Check actual disk space before recording. The server retains files until you archive them. See the [backup and cleanup instructions](deploy/README.md).

In a hosted room, the host sees the server space remaining after its disk reserve and the smaller amount available to this room. The estimate assumes 4K at 30 fps. It refreshes every 20 seconds and after a completed upload. Unsent media still needs space. Allow a margin for the actual bitrate, other sessions and upload delays.

## Development and verification

Requires Node.js 22 or later. For the Mac helper use macOS 15 or later with Swift 6. The test tools use desktop Chrome, FFmpeg and Python 3. Run these commands from this directory.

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
npm run e2e
npm start
```

The optional `npm run test:phone` opens a temporary public URL to an isolated guest page, uses two simulated cameras and removes its disposable server and data on exit. The other tests use no public tunnel. The direct transfer test forces a failed write, verifies retry, checks the guest never uploads recordings over HTTP and compares the SHA-256 of the download to the original browser recording.

All automated recordings use generated signals. The browser tests exercise two separate profiles, invitation access, recording control, network interruption, reconnect, download, decoding, storage failure, a forced renderer crash, synthetic 4K download and an emulated phone guest. Separate synthetic input tones verify the two mute buttons across both WAVs and the video soundtrack. Rehearse a sustained interview with the actual microphones, cameras and guest network before production use.

The studio uses the approved GAH Revenue cover, Source Sans 3 and Lucide icons. Font and icon licences are in `public/fonts` and `public/icons`. No camera or microphone access is requested on page load.
