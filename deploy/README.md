# Host a private studio on one Linux server

Use a dedicated Linux VPS with a public IPv4 address assigned directly to its network interface, Docker Engine with Compose v2, Python 3 and durable SSD storage. Keep the local Mac app for isolated Vocaster recordings. The VPS handles remote sessions.

## Prepare the server

1. Point one DNS A record directly to the VPS. Leave DNS proxying off. Use the same hostname for future sessions so guests can resume browser uploads.
2. Allow inbound TCP 80, 443 and 3478, UDP 443, 3478 and 49160–49200. Limit SSH to administrators. Keep 4197 private. This setup supports TURN over TCP and UDP on 3478. A network allowing only HTTPS on 443 may still block the call.
3. Put the studio source on the VPS. Create an empty, persistent directory at `/srv/gah-studio` for the Node container, owned by UID and GID 1000. Use a dedicated machine or volume where this UID is trusted. The app allows 80 GiB per room and pauses new uploads when less than 5 GiB would remain. Increase these values in `compose.yaml` for longer sessions if the disk permits.
4. From the repository root on the VPS, run the following commands. Replace both placeholders with your own hostname and IPv4 address. Run the directory command only for a new studio volume.

```sh
cd deploy
sudo install -d -o 1000 -g 1000 -m 0700 /srv/gah-studio
python3 prepare.py YOUR_STUDIO_HOSTNAME YOUR_PUBLIC_IPV4
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/..:/studio" -w /studio/deploy node:24-bookworm-slim \
  node password.js --env private/studio.env --out private/host-password.txt
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose logs --tail=40 caddy turn app
```

Keep `private/` at mode 0700. The password generator saves three random words and two digits in `private/host-password.txt` and adds a salted hash to the server environment. Store the password privately on the host’s Mac. The plaintext file is unnecessary on the server once the host has saved it. For an existing installation, run the password generator once and recreate the app container between interviews. It refuses to overwrite a password. There is no public reset form.

The host signs in using the password. The browser keeps a signed credential in tab-scoped session storage so a reload can restore access. The server validates it on reload and rejects it after 12 hours. Sign out to clear it on a shared device. The long `STUDIO_KEY` remains private for the download tool. Guests need only their name. The main address uses host approval. A room-specific link admits the guest directly.

FFmpeg is included in the Docker image. Requested exports run one at a time and use disk space under `/srv/gah-studio/exports`. Leave headroom for incoming recordings and large MP4 exports. Originals and completed exports have no automatic expiry. The host can clear an individual export or confirm deletion of an entire project under **Recordings**. Keep independent backups.

## Check the recording path

Open the studio over HTTPS. Caddy handles certificates and proxies the call signaling and uploads. The application's `/api/config` response should show `local: false` and `relay: true`. This indicates configuration only. For a test call, insert `?relay` before the `#` in both the host and guest URLs and reload both pages. In Chrome, inspect the selected ICE candidate pair in `chrome://webrtc-internals` for a candidate of type `relay`. Remove the query parameter before normal use.

If both names appear but the call stays on **Connecting**, the room has admitted both people and their browsers are still establishing audio and video. Leave the tabs open. After 12 seconds without a connection, the host retries through TURN if configured. Further attempts alternate between relay-only and normal routing. If the call still cannot connect, try another network before recording. Never reload an active recording to test the relay.

Use two computers on different networks. Record a short take, interrupt the guest network and reconnect. Wait for both files, download each as host and verify picture, sound, duration and the final words. Retain the local files until the downloads are checked.

## Download originals to the Mac

The host can use **Recordings** in Chrome or the download tool from the project directory. For the Mac shortcuts, create a private directory at `~/Library/Application Support/GAH Studio` with mode 0700. Save the following files with mode 0600.

- `origin` holds the studio's HTTPS origin, for example [https://studio.example.com](https://studio.example.com).
- `host-password.txt` holds the generated sign-in password. Double-click **Copy Studio Password.command** to copy it. Replace the clipboard contents before sharing anything.
- `host-key` holds the 64 hex characters from `STUDIO_KEY` for the download tool.

Keep these files and the entire `deploy/private` directory out of version control. The command-line tool also accepts `STUDIO_ORIGIN` and `STUDIO_KEY_FILE` to select another studio. Only use an origin you control.

```sh
node deploy/download.js --list
node deploy/download.js --room ROOM_UUID
```

Replace `ROOM_UUID` with the ID from the list. Each completed original goes into `~/Movies/GAH Studio/Downloads/<room-uuid>`. Repeating the command keeps existing originals and fetches missing files. Once the tracks are complete, the tool writes a SHA-256 manifest for the archive check below. Keep the originals unchanged and edit separate copies.

For a live rehearsal with generated media, install Chrome and FFmpeg and run the following from the project directory after `npm ci`. This creates a real room, forces both browsers through the relay, decodes the uploaded audio and video, then closes the room. It leaves the two short test recordings on the server.

```sh
config="$HOME/Library/Application Support/GAH Studio"
STUDIO_ORIGIN="$(cat "$config/origin")" STUDIO_PASSWORD_FILE="$config/host-password.txt" node test/hosted.js
```

The test interrupts the first guest upload and verifies the automatic retry. Set `STUDIO_TEST_4K=1` for two generated 3840 × 2160 camera streams and resolution checks on both downloads. This mode requires ffprobe and enough processing power to encode both streams simultaneously.

## Operate and recover

Run a single application instance. Avoid server restarts during a take. Watch free space and transfer allowances, including the host's downloads. Back up the entire `/srv/gah-studio` directory and `deploy/private/` off-server with encryption and restricted access. Test a restore between sessions. The room signing key, room records and recording parts must stay together. Recordings and finished exports stay on disk until the host or server administrator removes them. Agree on a retention period with guests.

To update between sessions, back up first, then run `docker compose pull caddy turn` and `docker compose up -d --build`. Rebuild the app with `docker compose build --pull app` first to refresh the Node base image. Test the updated versions before a real interview.

## Optional offline archive of original tracks

Use this when you want to move verified originals off the server and keep the room record. To delete a complete project instead, use **Recordings → Delete project** in the [host interface](../docs/recording.md#export-and-manage-a-project).

End the room, wait for uploads and download each server track into a dedicated folder. Keep the original download names. Check playback and keep a separate backup. From `deploy/` on the Mac, use Node 22 or later to hash the full exports.

```sh
node archive.js --exports "/path/to/room-downloads" > hashes.json
```

Transfer only the manifest to `deploy/private/hashes.json` on the VPS. Set `ROOM` to the ended room's UUID. Wait until everyone has stopped recording and uploading. Stopping the app affects all rooms. Run the following in `deploy/` on the VPS.

```sh
ROOM=YOUR_ROOM_UUID
chmod 0444 private/hashes.json
docker compose stop app
archive_studio_room() {
  docker compose run --rm --no-deps \
    -v "$PWD/archive.js:/app/archive.js:ro" \
    -v "$PWD/private/hashes.json:/run/hashes.json:ro" \
    app node archive.js --data /data --room "$ROOM" --manifest /run/hashes.json "$@"
}
archive_studio_room
```

The dry run verifies every finalized track against the full-file SHA-256 from the Mac. Review the filenames. If any verification fails, restart the app using `docker compose start app` and check the exports. The `--offline` flag is your confirmation that the server is stopped. The CLI does not detect running processes. Run the following only when ready to permanently remove those server copies.

```sh
archive_studio_room --offline --delete
docker compose start app
```

This leaves room records, archive receipts, unfinished uploads, local browser copies and separate Vocaster WAVs intact. A recovered partial recording with a finalized upload is included in verification and cleanup. Rerunning the same command with the same manifest can finish an interrupted cleanup.

Caddy's HTTPS documentation is at [https://caddyserver.com/docs/automatic-https](https://caddyserver.com/docs/automatic-https). Coturn's container and relay port guidance is at [https://github.com/coturn/coturn/blob/master/docker/coturn/README.md](https://github.com/coturn/coturn/blob/master/docker/coturn/README.md).
