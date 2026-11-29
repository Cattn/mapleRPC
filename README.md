# MapleRPC

MapleRPC shows what you are listening to in [Maple](https://play.maple.music/) on Discord. It is a plugin for [Sunbird](https://github.com/sunbird-tools/sunbird), the client mod for Discord Phoenix.

It does two things:

- **Discord activity:** adds a Maple listening activity, with the song title, artist, album artwork, timestamps, and a **Listen on Maple** button, to the presence updates Discord sends.
- **Now playing panel:** shows the song, artist, and a live progress bar above your account row at the bottom of the channel list, with a button that opens Maple.

## Limitations

Sunbird has no API for setting an activity directly, so MapleRPC rewrites the presence updates Phoenix sends on its own. That has consequences:

- **The activity changes only when Discord updates your presence.** Phoenix sends a presence update when your status changes (Online, Idle, Do Not Disturb), when it goes idle, and when its own activities change. A new song, a pause, or the end of playback reaches other people at the next of those updates, not immediately. To push the current song right away, switch your status and switch it back.
- **An old song can stay visible.** If playback stops and Discord sends no presence update afterward, others keep seeing the last song until the next update.
- **Desktop only.** Rewriting outgoing presence updates works on Desktop Phoenix. On Android and iOS, MapleRPC can't change your activity.
- **The panel is drawn on Windows only, and needs a newer Sunbird.** Sunbird draws the user panel only on Desktop Phoenix for Windows, and Sunbird 0.4.1 and earlier don't have it. Without it, MapleRPC still adds the activity and logs that the panel is unavailable.

## Installation

You need a Discord client with Sunbird installed (see [sunbird.tools](https://sunbird.tools/)).

In Discord, open **Settings → Sunbird**, install a plugin from a link, and enter:

```text
https://raw.githubusercontent.com/Cattn/mapleRPC/refs/heads/sunbird-build/maple-rpc.js
```

The `sunbird-build` branch holds the built plugin. To build it yourself instead, you need Node.js 23.6 or later and pnpm:

```sh
git clone -b sunbird https://github.com/Cattn/mapleRPC.git
cd mapleRPC
pnpm install
pnpm build
```

This writes `dist/maple-rpc.js`, which you install from a file in **Settings → Sunbird**. Either way, Sunbird asks to grant its permissions:

- `discord`: resolves album artwork and Maple's default cover through Discord's asset API.
- `http`: connects to the Maple API and opens Maple from the panel.
- `hooks`: rewrites outgoing presence updates to add the Maple activity.

Then connect your Maple account:

1. In a browser where you are signed in to Maple, open your API server, `https://api.maple.music`.
2. Open the browser's developer tools and find the cookies for that site (**Application → Cookies** in Chromium browsers, **Storage → Cookies** in Firefox).
3. Copy the value of `__Secure-maple.session_token`.
4. In Discord, open MapleRPC's page in Sunbird settings, paste the value into **Maple session cookie**, and save it.
5. Enable Discord integration in Maple and start playing a song.

You can paste just the value or the whole `name=value` pair. Choose **Show connection status** to check that MapleRPC connected.

## Updating

Sunbird's own updates cover only its catalog plugins, so install MapleRPC from the same link again to update it. If you built it yourself, pull and build again, then install `dist/maple-rpc.js` again:

```sh
git pull
pnpm build
```

If an update needs more permissions than your installed copy, Sunbird asks you to remove the plugin and install it again.

## Settings

- **Maple session cookie:** your Maple session, as above. It is masked in settings and kept out of plugin logs.
- **Maple API server URL:** defaults to `https://api.maple.music`. Use an HTTPS URL without credentials, a query, or a fragment. Changing it reconnects.
- **Reconnect / Disconnect:** start or stop MapleRPC's connection. Disconnecting does not sign you out of Maple.
- **Show connection status:** shows the current connection status as a toast.
- **Show Maple in your Discord activity:** enabled by default.
- **Show now playing above your account:** enabled by default.
- **Initial connection retry delay:** defaults to 5 seconds. Failed connections retry with increasing delays, up to 30 seconds. It applies on the next connection.
- **Clear playback after this many minutes without an update:** defaults to 10, between 1 and 30. Prevents an old song from staying visible indefinitely.
- **Show timestamps:** enabled by default. Adds progress to the activity when Maple supplies a playback position.
- **Show buttons:** enabled by default. Adds the Maple listening link and a valid additional link to the activity.

## Session and privacy

Sunbird's plugin HTTP client keeps no cookies and can't read response headers, so MapleRPC can't sign in with a username and password. It sends the session cookie you paste with each request to your Maple API server, and nowhere else.

The session lasts as long as Maple's session does. Signing out of Maple in that browser, or the session expiring, ends it. MapleRPC then shows a notice, and you need to paste a fresh cookie.

## How artwork works

Maple sends a signed artwork URL when the current track has a cover, and `maple` when it doesn't. MapleRPC asks Discord to resolve the artwork URL into an image asset. Until that succeeds, or when there is no cover, the activity uses the `maple` asset from the Maple Discord application. If neither resolves, the song still appears without an image.

A resolved cover stays cached for that track, including when Maple rotates the signed URL. Failed lookups are retried on the next playback update, at most every five seconds.

## Connection behavior

MapleRPC talks to Maple's Socket.IO server over Engine.IO v4 HTTP long-polling, since Sunbird plugins have no WebSockets. Sunbird ends any HTTP request that waits 15 seconds without data, which is shorter than Maple's 25-second heartbeat. When an idle poll ends that way, MapleRPC reconnects immediately without clearing playback, and Maple sends the current playback again on connect.

Pause, stop, and ended reports clear playback. Playback also expires at the reported track end or after the configured timeout without an update, whichever comes first. Losing the connection, disconnecting, or turning the plugin off clears it as well.

## Troubleshooting

- **Nothing appears for other people:** check the status with **Show connection status**, make sure Maple's Discord integration is on, then switch your Discord status and back to send a presence update. Also check Discord's activity privacy settings.
- **"Maple rejected the session cookie":** the session expired or was signed out. Copy a fresh `__Secure-maple.session_token` value.
- **"That doesn't look like a Maple session cookie":** paste only the cookie's value, or the full `name=value` pair, without quotes or other cookies.
- **The connection keeps retrying:** check the API server URL and that the server is reachable.
- **The default cover appears:** Discord couldn't resolve the cover yet. It is retried on the next playback update.
- **The panel doesn't appear:** it needs a Sunbird release newer than 0.4.1, is drawn only on Desktop Phoenix for Windows, and only while something is playing.

## Development

The sources live in `src/`. `transport.ts` implements the Engine.IO v4 polling and Socket.IO events Maple uses, through `phoenix.fetch`. `playback.ts` parses playback reports and calculates timestamps and expiry. `index.ts` handles settings, connection state, artwork, the presence rewrite, and the panel. `manifest.ts` holds the plugin's description, version, author, and permissions, which `build.ts` writes as the `// @` header lines of the bundle.

Plugins run in QuickJS, not a browser, so the code avoids `setTimeout`, `URL`, `AbortController`, and other web globals.

- `pnpm build` bundles `dist/maple-rpc.js` with esbuild. To publish a build, commit it as `maple-rpc.js` on the `sunbird-build` branch.
- `pnpm typecheck` downloads Sunbird's [`phoenix.d.ts`](https://github.com/sunbird-tools/sunbird/blob/main/crates/runtime/phoenix.d.ts) into `types/` and type-checks the plugin.

For a manual check, play a track and confirm the panel shows its progress. Then switch your Discord status and confirm the activity shows the song and its cover. Change tracks, pause, and disconnect, switching status after each, and confirm the activity follows.
