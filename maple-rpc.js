// @description Shows your Maple playback in your Discord activity and a now playing panel
// @version 2.2.2
// @author Cattn
// @permissions discord http hooks
"use strict";
(() => {
  // src/playback.ts
  var MAPLE_URL = "https://play.maple.music/";
  var HTTPS_URL = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)([/?#][^\s]*)?$/i;
  function httpsUrl(value) {
    if (typeof value !== "string" || value.length > 2048) return;
    const match = HTTPS_URL.exec(value);
    if (!match) return;
    const host = match[1].toLowerCase();
    const rest = match[2] === void 0 || !match[2].startsWith("/") ? `/${match[2] ?? ""}` : match[2];
    return { href: `https://${host}${rest}`, host: host.replace(/:443$/, ""), rest };
  }
  function text(value, limit = 128) {
    if (typeof value !== "string") return;
    return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, limit) || void 0;
  }
  function seconds(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86400 ? value : void 0;
  }
  function artworkKey(value) {
    if (value === "maple") return value;
    return httpsUrl(value)?.href;
  }
  function safeButtonUrl(value) {
    const url = httpsUrl(value);
    if (!url) return;
    if (["maple.kolf.pro", "maple.music"].includes(url.host)) return MAPLE_URL + url.rest.slice(1);
    return url.href;
  }
  function parsePlayback(value, now = Date.now()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const data = value;
    if (data.playing !== true) return null;
    const title = text(data.title);
    const id = typeof data.id === "string" && /^[\w-]{1,256}$/.test(data.id) ? data.id : void 0;
    const largeImageKey = artworkKey(data.largeImageKey);
    const position = seconds(data.position);
    const duration = seconds(data.duration);
    const { playbackRate } = data;
    if (!title || !id || !largeImageKey) return null;
    if (data.duration !== null && (duration === void 0 || duration === 0 || position !== void 0 && position >= duration)) return null;
    if (typeof playbackRate !== "number" || !Number.isFinite(playbackRate) || playbackRate <= 0 || playbackRate > 16) return null;
    const buttons = [];
    if (Array.isArray(data.buttons)) {
      for (const item of data.buttons.slice(0, 10)) {
        if (!item || typeof item !== "object") continue;
        const label = text(item.label, 32);
        const url = safeButtonUrl(item.url);
        if (label && url && url !== MAPLE_URL && label !== "Listen on Maple") {
          buttons.push({ label, url });
          break;
        }
      }
    }
    return {
      title,
      artist: text(data.artist),
      album: text(data.album),
      id,
      largeImageKey,
      largeImageText: text(data.largeImageText),
      position,
      duration,
      playbackRate,
      receivedAt: now,
      buttons
    };
  }
  function playbackExpiry(playback, staleMs2) {
    const staleAt = playback.receivedAt + staleMs2;
    if (playback.position === void 0 || playback.duration === void 0) return staleAt;
    return Math.min(staleAt, playback.receivedAt + (playback.duration - playback.position) / playback.playbackRate * 1e3);
  }
  function playbackTimestamps(playback) {
    if (playback.position === void 0) return;
    const start = playback.receivedAt - playback.position / playback.playbackRate * 1e3;
    return {
      start: Math.round(start),
      end: playback.duration === void 0 ? void 0 : Math.round(start + playback.duration / playback.playbackRate * 1e3)
    };
  }

  // src/transport.ts
  var MAX_RESPONSE_LENGTH = 256 * 1024;
  var IDLE_POLL_MS = 1e4;
  var COOKIE_NAMES = ["__Secure-maple.session_token", "maple.session_token"];
  function normalizeServerUrl(value) {
    const match = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)(\/[^\s?#@]*)?$/i.exec(value.trim());
    if (!match) throw new Error("Use an HTTPS Maple API URL without credentials, a query, or a fragment.");
    return `https://${match[1].toLowerCase()}${match[2] ?? ""}`.replace(/\/+$/, "");
  }
  function sessionCookieHeader(value) {
    const match = /^(?:((?:__Secure-)?[\w.-]*session_token)=)?([\w.~%+/=-]{16,4096})$/.exec(value.trim());
    if (!match) return;
    const [, name, token] = match;
    return (name ? [name] : COOKIE_NAMES).map((cookie) => `${cookie}=${token}`).join("; ");
  }
  var MapleRequestError = class extends Error {
    constructor(status2) {
      super(`Maple request failed (HTTP ${status2}).`);
      this.status = status2;
    }
    status;
  };
  var AuthenticationError = class extends Error {
  };
  var IdlePollExpired = class extends Error {
  };
  function describe(error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  function randomToken() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  var MapleConnection = class {
    constructor(serverUrl2, cookie, callbacks, retryMs = 5e3) {
      this.serverUrl = serverUrl2;
      this.cookie = cookie;
      this.callbacks = callbacks;
      this.retryMs = retryMs;
      this.retryMs = Math.max(1e3, Math.min(3e4, retryMs || 5e3));
    }
    serverUrl;
    cookie;
    callbacks;
    retryMs;
    stopped = false;
    start() {
      void this.run();
    }
    stop() {
      this.stopped = true;
    }
    async request(url, method = "GET", body) {
      const headers = { Cookie: this.cookie, "Cache-Control": "no-store" };
      if (body !== void 0) headers["Content-Type"] = "text/plain;charset=UTF-8";
      const response = await phoenix.fetch(url, { method, headers, body });
      const text2 = response.text();
      if (text2.length > MAX_RESPONSE_LENGTH) throw new Error("Maple response is too large.");
      if (!response.ok) throw new MapleRequestError(response.status);
      return text2;
    }
    async run() {
      let failures = 0;
      let resumed = false;
      while (!this.stopped) {
        if (!resumed) this.callbacks.onStatus("Connecting to Maple\u2026");
        try {
          await this.session(resumed, () => {
            failures = 0;
          });
          resumed = false;
        } catch (error) {
          if (this.stopped) return;
          if (error instanceof IdlePollExpired) {
            resumed = true;
            continue;
          }
          resumed = false;
          this.callbacks.onDisconnect();
          if (error instanceof AuthenticationError) {
            this.callbacks.onRejected();
            return;
          }
          phoenix.log.warn("Maple connection ended:", describe(error));
          this.callbacks.onStatus("Maple connection lost. Retrying\u2026");
        }
        if (this.stopped) return;
        await phoenix.sleep(Math.min(3e4, this.retryMs * 2 ** Math.min(failures++, 5)));
      }
    }
    async session(resumed, onConnect) {
      const base = `${this.serverUrl}/socket.io/?EIO=4&transport=polling`;
      const opening = await this.request(`${base}&t=${randomToken()}`);
      if (this.stopped) return;
      if (!opening.startsWith("0")) throw new Error("Invalid Engine.IO handshake.");
      const handshake = JSON.parse(opening.slice(1));
      const { sid } = handshake ?? {};
      if (typeof sid !== "string" || !/^[\w-]{1,256}$/.test(sid)) throw new Error("Invalid Engine.IO handshake.");
      const pollUrl = () => `${base}&sid=${encodeURIComponent(sid)}&t=${randomToken()}`;
      const send = async (packet) => {
        if (await this.request(pollUrl(), "POST", packet) !== "ok") throw new Error("Invalid Engine.IO acknowledgement.");
      };
      await send("40");
      let connected = false;
      const connectDeadline = Date.now() + 15e3;
      while (!this.stopped) {
        if (!connected && Date.now() > connectDeadline) throw new Error("Maple did not accept the connection.");
        const startedAt = Date.now();
        let body;
        try {
          body = await this.request(pollUrl());
        } catch (error) {
          if (connected && !(error instanceof MapleRequestError) && Date.now() - startedAt >= IDLE_POLL_MS) throw new IdlePollExpired();
          throw error;
        }
        if (this.stopped) return;
        for (const packet of body.split("")) {
          if (this.stopped) return;
          if (packet === "2") {
            await send("3");
          } else if (packet === "1" || packet === "41") {
            throw new Error("Maple closed the connection.");
          } else if (packet.startsWith("44")) {
            throw new AuthenticationError();
          } else if (packet.startsWith("40")) {
            if (connected) throw new Error("Duplicate Socket.IO connection.");
            const namespace = JSON.parse(packet.slice(2));
            if (typeof namespace?.sid !== "string") throw new Error("Invalid Socket.IO connection.");
            connected = true;
            onConnect();
            if (!resumed) this.callbacks.onStatus("Connected. Waiting for Maple playback\u2026");
          } else if (packet.startsWith("42")) {
            const match = /^42(?:\d+)?(\[.*\])$/s.exec(packet);
            if (!connected || !match) throw new Error("Invalid Socket.IO event.");
            const event = JSON.parse(match[1]);
            if (!Array.isArray(event) || typeof event[0] !== "string") throw new Error("Invalid Socket.IO event.");
            if (event[0] === "rpcUpdate") {
              try {
                this.callbacks.onUpdate(event[1]);
              } catch (error) {
                phoenix.log.error("Handling Maple playback failed:", describe(error));
              }
            }
          } else if (packet !== "6" && !packet.startsWith("4")) {
            throw new Error("Unsupported Engine.IO packet.");
          }
        }
      }
    }
  };

  // src/index.ts
  var applicationId = "1360456499263963156";
  var artworkRetryMs = 5e3;
  var activitySource = "maple-rpc";
  var timestampSlackMs = 2e3;
  var panelTitleLength = 30;
  var panelSubtitleLength = 34;
  var running = true;
  var generation = 0;
  var timerRevision = 0;
  var connection;
  var serverUrl = "";
  var currentPlayback = null;
  var currentExpiry = 0;
  var cover;
  var defaultArtwork;
  var defaultArtworkPending = false;
  var panel;
  var ticking = false;
  var panelMissingLogged = false;
  var syncedActivity;
  var activitySynced = false;
  var syncQueued = false;
  var syncFailures = 0;
  var activityFieldsLogged = false;
  var status = "Disconnected.";
  var settings = phoenix.settings.define({
    sessionCookie: {
      type: "secret",
      title: "Maple session cookie",
      description: "The value of the __Secure-maple.session_token cookie for your Maple API server, copied from your browser while signed in to Maple.",
      default: "",
      onChange: () => connect(true)
    },
    serverUrl: {
      type: "text",
      title: "Maple API server URL",
      description: "HTTPS only, without credentials, a query, or a fragment.",
      default: "https://api.maple.music",
      onChange: () => connect(true)
    },
    reconnect: {
      type: "button",
      title: "Reconnect",
      onPress: () => connect(true)
    },
    disconnect: {
      type: "button",
      title: "Disconnect",
      onPress: () => {
        disconnect();
        phoenix.ui.toast(status);
      }
    },
    showStatus: {
      type: "button",
      title: "Show connection status",
      onPress: () => phoenix.ui.toast(status)
    },
    showPresence: {
      type: "switch",
      title: "Show Maple in your Discord activity",
      description: "Desktop only.",
      default: true,
      onChange: () => queueActivitySync()
    },
    showPanel: {
      type: "switch",
      title: "Show now playing above your account",
      description: "A panel with the song and its progress. Desktop only, on Sunbird releases newer than 0.4.1.",
      default: true,
      onChange: () => drawPanel()
    },
    retryDelay: {
      type: "number",
      title: "Initial connection retry delay (seconds)",
      description: "Failed connections retry with increasing delays, up to 30 seconds.",
      default: 5
    },
    staleTimeout: {
      type: "number",
      title: "Clear playback after this many minutes without an update",
      description: "Between 1 and 30 minutes.",
      default: 10,
      onChange: () => refresh()
    },
    enableTimestamps: {
      type: "switch",
      title: "Show timestamps",
      description: "When Maple supplies a playback position.",
      default: true,
      onChange: () => queueActivitySync()
    },
    enableButtons: {
      type: "switch",
      title: "Show buttons",
      description: "Listen on Maple, and one valid additional link.",
      default: true,
      onChange: () => queueActivitySync()
    }
  });
  function setStatus(value, toast = false) {
    if (value !== status) phoenix.log.info(value);
    status = value;
    if (toast) phoenix.ui.toast(`MapleRPC: ${value}`);
  }
  function after(ms, run) {
    const revision = timerRevision;
    void phoenix.sleep(Math.max(0, Math.min(36e5, ms))).then(() => {
      if (running && revision === timerRevision) run();
    });
  }
  function livePlayback() {
    return running && currentPlayback && Date.now() < currentExpiry ? currentPlayback : null;
  }
  function clearPlayback() {
    ++timerRevision;
    currentPlayback = null;
    currentExpiry = 0;
    drawPanel();
    queueActivitySync();
  }
  function disconnect() {
    ++generation;
    connection?.stop();
    connection = void 0;
    cover = void 0;
    clearPlayback();
    setStatus("Disconnected.");
  }
  function connect(manual = false) {
    disconnect();
    if (!running) return;
    const attempt = generation;
    try {
      serverUrl = normalizeServerUrl(settings.serverUrl);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Invalid Maple API URL.", manual);
      return;
    }
    const cookie = sessionCookieHeader(settings.sessionCookie);
    if (!cookie) {
      setStatus(settings.sessionCookie.trim() ? "That doesn't look like a Maple session cookie. Paste the cookie's value again." : "Paste your Maple session cookie in MapleRPC's settings.", manual);
      return;
    }
    const current = () => running && generation === attempt;
    connection = new MapleConnection(serverUrl, cookie, {
      onUpdate(value) {
        if (!current()) return;
        const playback = parsePlayback(value);
        if (!playback) {
          clearPlayback();
          setStatus("Connected. No active playback.");
          return;
        }
        currentPlayback = playback;
        setStatus("Connected. Receiving playback.");
        refresh();
      },
      onDisconnect() {
        if (current()) clearPlayback();
      },
      onStatus(value) {
        if (current()) setStatus(value);
      },
      onRejected() {
        if (current()) setStatus("Maple rejected the session cookie. Paste a fresh one in MapleRPC's settings.", true);
      }
    }, settings.retryDelay * 1e3);
    connection.start();
  }
  function staleMs() {
    return Math.max(1, Math.min(30, settings.staleTimeout || 10)) * 6e4;
  }
  function refresh() {
    ++timerRevision;
    const playback = currentPlayback;
    if (!running || !playback) {
      drawPanel();
      return;
    }
    currentExpiry = playbackExpiry(playback, staleMs());
    if (Date.now() >= currentExpiry) {
      clearPlayback();
      setStatus("Connected. Playback expired; waiting for a fresh update.");
      return;
    }
    after(currentExpiry - Date.now(), () => {
      if (currentPlayback !== playback) return;
      clearPlayback();
      setStatus("Connected. Playback expired; waiting for a fresh update.");
    });
    trackArtwork(playback);
    drawPanel();
    queueActivitySync();
  }
  async function externalAsset(url) {
    try {
      const response = await phoenix.discord.post(`/applications/${applicationId}/external-assets`, { urls: [url] });
      if (!response.ok) return;
      const items = response.json();
      const path = Array.isArray(items) ? items[0]?.external_asset_path : void 0;
      return typeof path === "string" && path ? `mp:${path}` : void 0;
    } catch {
      return;
    }
  }
  async function applicationAsset(name) {
    try {
      const response = await phoenix.discord.get(`/oauth2/applications/${applicationId}/assets`);
      if (!response.ok) return;
      const items = response.json();
      if (!Array.isArray(items)) return;
      const asset = items.find((item) => item && typeof item === "object" && item.name === name);
      return typeof asset?.id === "string" ? asset.id : void 0;
    } catch {
      return;
    }
  }
  function trackKey(playback) {
    return JSON.stringify([serverUrl, playback.id, playback.title, playback.artist, playback.album]);
  }
  function trackArtwork(playback) {
    const track = trackKey(playback);
    const url = playback.largeImageKey === "maple" ? void 0 : playback.largeImageKey;
    if (cover?.track !== track || cover.url !== url) {
      const previous = cover?.track === track ? cover.assetId ?? cover.previous : void 0;
      cover = url ? { track, url, previous } : void 0;
    }
    if (cover && !cover.assetId) void resolveCover(cover);
    void resolveDefaultArtwork();
  }
  async function resolveCover(target) {
    if (target.pending || target.failedAt !== void 0 && Date.now() - target.failedAt < artworkRetryMs) return;
    target.pending = true;
    const asset = await externalAsset(target.url);
    target.pending = false;
    if (asset) {
      target.assetId = asset;
      queueActivitySync();
    } else target.failedAt = Date.now();
  }
  async function resolveDefaultArtwork() {
    if (defaultArtwork || defaultArtworkPending) return;
    defaultArtworkPending = true;
    defaultArtwork = await applicationAsset("maple");
    defaultArtworkPending = false;
    if (defaultArtwork) queueActivitySync();
  }
  function activityChanged(previous, next) {
    if (!previous || !next) return previous !== next;
    const { timestamps: before, ...restBefore } = previous;
    const { timestamps: later, ...restAfter } = next;
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter)) return true;
    if (!before || !later) return before !== later;
    if (Math.abs(before.start - later.start) > timestampSlackMs) return true;
    if (before.end === void 0 || later.end === void 0) return before.end !== later.end;
    return Math.abs(before.end - later.end) > timestampSlackMs;
  }
  function queueActivitySync() {
    if (syncQueued || syncFailures >= 3 || typeof phoenix.discord?.command !== "function") return;
    syncQueued = true;
    void phoenix.sleep(500).then(syncActivity);
  }
  function activitySetter() {
    const discord = phoenix.discord;
    return typeof discord.setActivity === "function" ? (activity) => discord.setActivity(activity) : void 0;
  }
  async function syncActivity() {
    syncQueued = false;
    const activity = running ? presenceActivity() : void 0;
    if (activitySynced && !activityChanged(syncedActivity, activity)) return;
    try {
      const setActivity = activitySetter();
      if (setActivity) {
        await setActivity(activity ?? null);
      } else {
        await phoenix.discord.command("set_activity", activity ? { source: activitySource, activity } : { source: activitySource });
        await phoenix.discord.command("publish_presence", {});
      }
      syncedActivity = activity;
      activitySynced = true;
      syncFailures = 0;
      if (activity && !activityFieldsLogged) {
        activityFieldsLogged = true;
        const local = await phoenix.discord.command("get_local_presence", {});
        const kept = local?.activities?.find((item) => item.application_id === applicationId);
        phoenix.log.info(kept ? `Discord kept these activity fields: ${Object.keys(kept).sort().join(", ")}` : "Discord's local presence doesn't list the Maple activity.");
      }
    } catch (error) {
      activitySynced = false;
      syncFailures++;
      phoenix.log.warn(
        `Setting the Discord activity failed${syncFailures >= 3 ? "; falling back to presence updates Discord sends" : ""}:`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }
  function buttonsFor(playback) {
    return [{ label: "Listen on Maple", url: MAPLE_URL }, ...playback.buttons];
  }
  function presenceActivity() {
    const playback = livePlayback();
    if (!playback || !settings.showPresence) return;
    const activity = {
      application_id: applicationId,
      name: "Maple",
      type: 2,
      status_display_type: 2,
      flags: 1,
      details: playback.title,
      state: playback.artist,
      timestamps: settings.enableTimestamps ? playbackTimestamps(playback) : void 0
    };
    if (settings.enableButtons) {
      const buttons = buttonsFor(playback);
      activity.buttons = buttons.map((button) => button.label);
      activity.metadata = { button_urls: buttons.map((button) => button.url) };
    }
    const playbackCover = cover?.track === trackKey(playback) ? cover : void 0;
    const image = playbackCover?.assetId ?? playbackCover?.previous ?? defaultArtwork;
    if (image) activity.assets = { large_image: image, large_text: playback.largeImageText || playback.title };
    return activity;
  }
  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1e3));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const secs = String(total % 60).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}` : `${minutes}:${secs}`;
  }
  function truncate(text2, limit) {
    const characters = Array.from(text2);
    return characters.length <= limit ? text2 : `${characters.slice(0, limit - 3).join("").trimEnd()}...`;
  }
  function panelFor(playback) {
    const value = {
      title: truncate(playback.title, panelTitleLength),
      subtitle: playback.artist === void 0 ? void 0 : truncate(playback.artist, panelSubtitleLength)
    };
    const timestamps = playbackTimestamps(playback);
    if (timestamps?.end !== void 0 && timestamps.end > timestamps.start) {
      const length = timestamps.end - timestamps.start;
      const elapsed = Math.min(length, Math.max(0, Date.now() - timestamps.start));
      value.progress = { value: elapsed / length, start: formatTime(elapsed), end: formatTime(length) };
    }
    if (phoenix.ui.openUrl && playback.buttons.length > 0) {
      value.buttons = playback.buttons.map((button) => ({
        label: button.label,
        onPress: () => {
          try {
            phoenix.ui.openUrl?.(button.url);
          } catch {
            phoenix.ui.toast("Unable to open that link.");
          }
        }
      }));
    }
    return value;
  }
  function drawPanel() {
    const playback = settings.showPanel ? livePlayback() : null;
    if (!playback) {
      panel?.update(null);
      return;
    }
    const value = panelFor(playback);
    if (panel) panel.update(value);
    else if (typeof phoenix.ui.addUserPanel === "function") panel = phoenix.ui.addUserPanel(value);
    else {
      if (!panelMissingLogged) phoenix.log.warn("This Sunbird version has no now playing panel; update Sunbird to show it.");
      panelMissingLogged = true;
      return;
    }
    if (value.progress) void tickPanel();
  }
  async function tickPanel() {
    if (ticking) return;
    ticking = true;
    try {
      while (running) {
        await phoenix.sleep(1e3);
        const playback = settings.showPanel ? livePlayback() : null;
        if (!playback || playback.position === void 0) break;
        panel?.update(panelFor(playback));
      }
    } finally {
      ticking = false;
    }
  }
  if (typeof phoenix.gateway?.onSend === "function") {
    phoenix.gateway.onSend(3, (payload) => {
      if (syncFailures < 3 && typeof phoenix.discord?.command === "function") return;
      const activities = Array.isArray(payload.activities) ? payload.activities.filter((item) => !(item && typeof item === "object" && item.application_id === applicationId)) : [];
      const activity = presenceActivity();
      payload.activities = activity ? [...activities, activity] : activities;
      phoenix.log.info(activity ? `Presence update sent with Maple: ${activity.details}${activity.assets ? "" : " (no artwork yet)"}` : `Presence update sent without Maple: ${livePlayback() ? "activity turned off in settings" : "nothing playing"}`);
      return payload;
    });
    phoenix.log.info("Watching outgoing presence updates.");
  } else {
    phoenix.log.warn("This client can't rewrite presence updates; only the now playing panel is available.");
  }
  async function watchAccount() {
    let accountId;
    while (running) {
      await phoenix.sleep(5e3);
      if (!running || !syncedActivity || typeof phoenix.discord?.me !== "function") continue;
      try {
        const id = (await phoenix.discord.me())?.id;
        if (id && accountId && id !== accountId) {
          activitySynced = false;
          queueActivitySync();
        }
        if (id) accountId = id;
      } catch {
        continue;
      }
    }
  }
  void watchAccount();
  phoenix.onUnload(() => {
    running = false;
    panel = void 0;
    disconnect();
    if (activitySynced && syncedActivity && !activitySetter() && typeof phoenix.discord?.command === "function") {
      void phoenix.discord.command("set_activity", { source: activitySource }).then(() => phoenix.discord.command("publish_presence", {})).catch(() => void 0);
    }
  });
  connect();
})();
