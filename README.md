# MapleRPC

MapleRPC shows what you are listening to in [Maple](https://play.maple.music/) on Discord. It is a plugin for [Sunbird](https://github.com/sunbird-tools/sunbird), the client mod for Discord Phoenix.

It does two things:

- **Discord activity:** sets a Maple listening activity with the song title, artist, album artwork, timestamps, and a **Listen on Maple** button.
- **Now playing panel:** shows the song, artist, cover, and a live progress bar above your account row at the bottom of the channel list. Long titles and artists are shortened with "...".

## Limitations

- **Your profile needs a Discord sign-in.** Sunbird has no way for a plugin to publish an activity right away, so MapleRPC sends it to Discord itself, with an account you sign in to once. Without that, MapleRPC adds the song to the presence updates Phoenix happens to send, so others see it late.
- **Closing Discord.** If Discord closes while a song plays, it can stay on your profile for up to 20 minutes.
- **Desktop only.** MapleRPC needs Sunbird 0.8.7 or later on Desktop Phoenix.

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
- `http`: connects to the Maple API, shows covers in the panel, and opens links.
- `gateway-send`: adds the Maple activity to outgoing presence updates while you aren't signed in to Discord.

Then link your Maple account:

1. In Discord, open MapleRPC's page in Sunbird settings and choose **Link**. Maple opens in your browser.
2. Check that Maple shows the same code as the banner in Discord, then choose **Allow**.
3. Back in MapleRPC's settings, choose **Sign in** next to **Discord profile**, and authorize Maple on Discord's page.
4. Enable Discord integration in Maple and start playing a song.

The **Connection** row in MapleRPC's settings shows whether it connected.

## Updating

Sunbird's own updates cover only its catalog plugins, so install MapleRPC from the same link again to update it. If you built it yourself, pull and build again, then install `dist/maple-rpc.js` again:

```sh
git pull
pnpm build
```

If an update needs more permissions than your installed copy, Sunbird asks you to remove the plugin and install it again.

Versions before 3.0.0 used a session cookie you pasted. Clear that setting before updating, then link your account.

## Settings

- **Maple account:** links or unlinks your account.
- **Connection:** shows the connection status, with a button to reconnect.
- **Discord profile:** signs in to or out of Discord, so your song shows on your profile right away.
- **Show on your profile:** adds the song to your Discord activity.
- **Show song progress on your profile:** adds timestamps when Maple supplies a playback position.
- **Show a Listen on Maple button on your profile:** also adds one valid extra link.
- **Show the song above your name:** the now playing panel, which only you see.
- **Minutes before a stuck song is hidden:** defaults to 10. Clears the song if Maple stops sending updates.
- **Maple server:** defaults to `https://api.maple.music`. Use an HTTPS URL without credentials, a query, or a fragment.

## Linking and privacy

MapleRPC never sees your Maple password. Linking gives it one permission, seeing what you're listening to, and you can remove it at any time with **Unlink** or under **Linked apps** in Maple's settings.

You can link as many Discord installs as you like. Each has its own link, so unlinking one leaves the others alone. The link is kept in the plugin's storage on this device and is only sent to your Maple API server.

### Discord sign-in

Discord's page says Maple can also see and change your friends list. That comes with the only permission Discord offers for updating a profile this way, and MapleRPC never uses it: it only reads your username, and sets or clears the song. The sign-in is kept in the plugin's storage on this device and is only sent to Discord. **Sign out** forgets it here. To remove Maple's access everywhere, use **Authorized Apps** in Discord's settings.

## How artwork works

Maple sends a signed artwork URL when the current track has a cover, and `maple` when it doesn't. While you're signed in to Discord, MapleRPC sends that URL and Discord loads it. Otherwise MapleRPC asks Discord to resolve the artwork URL into an image asset. Until that succeeds, or when there is no cover, the activity uses the `maple` asset from the Maple Discord application. If neither resolves, the song still appears without an image.

A resolved cover stays cached for that track, including when Maple rotates the signed URL. Failed lookups are retried on the next playback update, at most every five seconds.

## Connection behavior

MapleRPC talks to Maple's Socket.IO server over Engine.IO v4 HTTP long-polling, since Sunbird plugins have no WebSockets. Sunbird ends any HTTP request that waits 15 seconds without data, which is shorter than Maple's 25-second heartbeat. When an idle poll ends that way, MapleRPC reconnects immediately without clearing playback, and Maple sends the current playback again on connect.

Pause, stop, and ended reports clear playback. Playback also expires at the reported track end or after the configured timeout without an update, whichever comes first. Losing the connection, unlinking, or turning the plugin off clears it as well.

## Troubleshooting

- **Nothing appears for other people:** check the **Connection** row and make sure Maple's Discord integration is on. Sign in under **Discord profile**, and check that row for errors. Also check Discord's activity privacy settings.
- **"Maple is no longer linked":** it was removed in Maple's settings, or wasn't used for a year. Link your account again.
- **"This Maple server doesn't support linking MapleRPC yet":** a custom server needs a Maple API version that includes the MapleRPC app.
- **"Maple's Discord app doesn't allow signing in yet":** the Discord application needs the Social SDK and **Public Client** turned on in Discord's developer portal.
- **The connection keeps retrying:** check the Maple server setting and that the server is reachable.
- **The default cover appears:** Discord couldn't resolve the cover yet. It is retried on the next playback update.
- **The panel doesn't appear:** it only shows while something is playing.

## Development

The sources live in `src/`. `transport.ts` implements the Engine.IO v4 polling and Socket.IO events Maple uses, through `phoenix.fetch`. `oauth.ts` signs in with the OAuth device flow, and stores and renews tokens. `link.ts` uses it for Maple. `profile.ts` uses it for Discord, and publishes the activity through Discord's headless sessions. `playback.ts` parses playback reports and calculates timestamps and expiry. `index.ts` handles settings, connection state, artwork, the presence rewrite, and the panel. `manifest.ts` holds the plugin's description, version, author, requirements, and permissions, which `build.ts` writes as the `// @` header lines of the bundle.

Plugins run in QuickJS, not a browser, so the code avoids `setTimeout`, `URL`, `AbortController`, and other web globals.

- `pnpm build` bundles `dist/maple-rpc.js` with esbuild. To publish a build, commit it as `maple-rpc.js` on the `sunbird-build` branch.
- `pnpm typecheck` downloads Sunbird's [`phoenix.d.ts`](https://github.com/sunbird-tools/sunbird/blob/main/crates/runtime/phoenix.d.ts) into `types/` and type-checks the plugin.

For a manual check, play a track and confirm the panel shows its progress. Confirm another account sees the song and its cover on your profile. Change tracks, pause, and unlink, and confirm both follow within a few seconds.
