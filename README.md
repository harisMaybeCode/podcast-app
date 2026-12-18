# Podcast studio

Record a two-person video podcast in a browser. Each person records on their own device while a smaller video stream carries the conversation. If an upload stalls, the browser keeps the saved footage and retries. The host can download the original tracks or make a combined episode.

**Make it yours.** I use this studio for *Growth After Headcount*. That’s my show, cover and color palette. Anyone can copy the app, run it on their own server and customize it for their podcast. [Change the name, artwork, colors and waiting room](BRANDING.md) or start with the example as it is.

![The Growth After Headcount example waiting room with an orange typing prompt](docs/waiting-room.png)

## Choose a setup

| What you want to do | Where to start |
| --- | --- |
| Try a recording on one computer | [Run locally](#run-locally) with a camera, microphone and Chrome. |
| Interview a remote guest | [Deploy your own studio](deploy/README.md) with a domain, HTTPS and persistent storage. The guest opens your link on a phone or computer. |
| Record two people in the same room | Share one camera and a mic mix. For separate microphone tracks and independent mute buttons, use the [Mac helper with a Vocaster Two](mac/README.md). |
| Test a phone before setting up a server | Use the [temporary QR code](docs/recording.md#test-with-your-phone) from the Mac studio for a short rehearsal. |

## Run locally

Install Node.js 22 or newer and Chrome. Run these commands in a terminal.

```sh
git clone https://github.com/harisMaybeCode/podcast-app.git
cd podcast-app
npm ci
npm start
```

Open [http://127.0.0.1:4197/](http://127.0.0.1:4197/) on the same computer. Local mode opens the host controls directly. Choose **In person → Enable camera & mic → Set up recording**. Record ten seconds, choose **Finish recording**, wait for verification and play back the original from **Recordings**. Keep the terminal open while the studio runs.

- **Local files** go under `~/Movies/GAH Studio` by default. Set `STUDIO_DATA` to use a different persistent directory outside the repository.
- **Exports** require FFmpeg on the machine running the server. The Docker image includes it. You can record and download originals without it.
- **On a Mac**, you can double-click `Open Studio.command` to launch the studio. For separate Vocaster tracks, install the Xcode Command Line Tools on macOS 15 or later with Swift 6.
- **Remote guests** need an HTTPS address they can reach. The local address above only works on your computer. Follow the [hosting guide](deploy/README.md) to create your own host password and guest address.

## What the studio does

| Feature | How it works |
| --- | --- |
| Guest entry | The studio types a command, draws the graph and cycles through shuffled greetings. Guests can enter their name immediately. The waiting room shuffles its own jokes until the host lets the guest in. A private room link skips the wait. |
| Recording controls | The host starts, pauses, resumes and finishes takes. A guest can leave at any time. Pausing keeps the call open. |
| Picture and sound | Each remote participant selects a camera, microphone and resolution up to 4K at 30 fps. In supported browsers, use **Audio output** to switch headphones or speakers during the call. |
| Local backup | The browser saves small pieces in IndexedDB and retries interrupted uploads. [Recover a take](docs/recording.md#recover-a-take). |
| Upload progress | The studio uploads parts in parallel. After a take, each person sees their upload speed and estimated time remaining. The host can follow both uploads until the server verifies them. |
| Refresh and rejoin | Refreshing the same tab restores a waiting request or an open room. **A refresh interrupts recording on that device.** Check the saved portion and start a fresh take. |
| In-person audio | The optional Mac helper captures two 48 kHz, 24-bit mono WAVs from a Vocaster Two. Mute either speaker independently and monitor both levels. |
| Downloads | Keep the original WebM files, extract individual WAVs, mix both voices into one MP3, or make a 1080p or 4K MP4. Remote video is side by side. [See the export options](docs/recording.md#export-and-manage-a-project). |
| Storage | See free disk space, low-storage warnings and project sizes. Create exports on demand. Clear individual exports or confirm deletion of a whole project. There is no scheduled deletion of recordings or finished exports. |

The studio produces files you can edit and publish yourself. It does not publish to podcast directories or YouTube.

## Run an interview

1. Share your hosted studio address. Sign in as host, choose **Remote** and select **Let in** when your guest appears.
2. Check both previews, wear headphones and record a short test. Start a fresh take for the interview.
3. Choose **Finish recording** and keep both tabs open until **Both recordings verified** appears. Listen to the end of each file and save a separate backup.
4. Choose **End session** to close the room and revoke its link. **Leave room** only disconnects your device. [Reopen and close a previous room](docs/recording.md#close-a-room).

## Guides

- [Recording guide](docs/recording.md) covers phones, 4K capture, in-person audio, recovery, storage and exports.
- [Branding guide](BRANDING.md) walks through a new show name, square cover art, colors, host defaults and the rotating waiting-room messages.
- [Hosting guide](deploy/README.md) covers Docker, HTTPS, the TURN relay, credentials, downloads and backups.
- [Mac audio guide](mac/README.md) covers the optional Swift helper and microphone routing.
- [Development and tests](docs/recording.md#development-and-verification) explains how to verify the studio with synthetic media.

## Reuse

See [LICENSE](LICENSE) for permission to copy and customize the app. Use your own artwork for your show. The bundled [Source Sans 3 font](public/fonts/Source-Sans-3-OFL.txt) and [Lucide icons](public/icons/LICENSE) have their own licenses.
