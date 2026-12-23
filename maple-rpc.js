// @description Shows your Maple playback in your Discord activity and a now playing panel
// @version 3.2.0
// @author Cattn
// @platform desktop
// @min-sunbird 2026.12.21
// @permissions discord http gateway-send
"use strict";
(() => {
  // src/transport.ts
  var MAX_RESPONSE_LENGTH = 256 * 1024;
  var IDLE_POLL_MS = 1e4;
  function normalizeServerUrl(value) {
    const match = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)(\/[^\s?#@]*)?$/i.exec(value.trim());
    if (!match) throw new Error("Use an HTTPS Maple API URL without credentials, a query, or a fragment.");
    return `https://${match[1].toLowerCase()}${match[2] ?? ""}`.replace(/\/+$/, "");
  }
  var RequestError = class extends Error {
    constructor(status2, code) {
      super(`Request failed (HTTP ${status2}).`);
      this.status = status2;
      this.code = code;
    }
    status;
    code;
  };
  var LinkRequiredError = class extends Error {
  };
  var TokenRejectedError = class extends Error {
  };
  var IdlePollExpired = class extends Error {
  };
  function describe(error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  function randomToken() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function errorCode(body) {
    try {
      const code = JSON.parse(body)?.error;
      return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : void 0;
    } catch {
      return;
    }
  }
  async function send(url, init = {}) {
    const response = await phoenix.fetch(url, {
      ...init,
      headers: { "Cache-Control": "no-store", ...init.headers },
      redirectHosts: []
    });
    const text2 = response.text();
    if (text2.length > MAX_RESPONSE_LENGTH) throw new Error("The response is too large.");
    if (!response.ok) throw new RequestError(response.status, errorCode(text2));
    return text2;
  }
  var MapleConnection = class {
    constructor(serverUrl2, getToken, callbacks, retryMs = 5e3) {
      this.serverUrl = serverUrl2;
      this.getToken = getToken;
      this.callbacks = callbacks;
      this.retryMs = retryMs;
      this.retryMs = Math.max(1e3, Math.min(3e4, retryMs || 5e3));
    }
    serverUrl;
    getToken;
    callbacks;
    retryMs;
    stopped = false;
    rejectedToken;
    start() {
      void this.run();
    }
    stop() {
      this.stopped = true;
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
          if (error instanceof TokenRejectedError) continue;
          resumed = false;
          this.callbacks.onDisconnect();
          if (error instanceof LinkRequiredError) {
            this.callbacks.onLinkLost();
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
      const token = await this.getToken(this.rejectedToken);
      if (this.stopped) return;
      const base = `${this.serverUrl}/socket.io/?EIO=4&transport=polling`;
      const opening = await send(`${base}&t=${randomToken()}`, { headers: { Authorization: `Bearer ${token}` } });
      if (this.stopped) return;
      if (!opening.startsWith("0")) throw new Error("Invalid Engine.IO handshake.");
      const handshake = JSON.parse(opening.slice(1));
      const { sid } = handshake ?? {};
      if (typeof sid !== "string" || !/^[\w-]{1,256}$/.test(sid)) throw new Error("Invalid Engine.IO handshake.");
      const pollUrl = () => `${base}&sid=${encodeURIComponent(sid)}&t=${randomToken()}`;
      const sendPacket = async (packet) => {
        const headers = { "Content-Type": "text/plain;charset=UTF-8" };
        if (await send(pollUrl(), { method: "POST", headers, body: packet }) !== "ok") throw new Error("Invalid Engine.IO acknowledgement.");
      };
      await sendPacket("40");
      let connected = false;
      const connectDeadline = Date.now() + 15e3;
      while (!this.stopped) {
        if (!connected && Date.now() > connectDeadline) throw new Error("Maple did not accept the connection.");
        const startedAt = Date.now();
        let body;
        try {
          body = await send(pollUrl());
        } catch (error) {
          if (connected && !(error instanceof RequestError) && Date.now() - startedAt >= IDLE_POLL_MS) throw new IdlePollExpired();
          throw error;
        }
        if (this.stopped) return;
        for (const packet of body.split("")) {
          if (this.stopped) return;
          if (packet === "2") {
            await sendPacket("3");
          } else if (packet === "1" || packet === "41") {
            throw new Error("Maple closed the connection.");
          } else if (packet.startsWith("44")) {
            if (!packet.includes("Invalid session")) throw new Error("Maple refused the connection.");
            if (this.rejectedToken !== void 0 && this.rejectedToken !== token) throw new LinkRequiredError();
            this.rejectedToken = token;
            throw new TokenRejectedError();
          } else if (packet.startsWith("40")) {
            if (connected) throw new Error("Duplicate Socket.IO connection.");
            const namespace = JSON.parse(packet.slice(2));
            if (typeof namespace?.sid !== "string") throw new Error("Invalid Socket.IO connection.");
            connected = true;
            this.rejectedToken = void 0;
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

  // src/oauth.ts
  var DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
  var EXPIRY_MARGIN_MS = 6e4;
  function postForm(url, body) {
    return send(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: Object.entries(body).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")
    });
  }
  function parseTokens(body) {
    const { access_token, refresh_token, expires_in } = JSON.parse(body) ?? {};
    if (typeof access_token !== "string" || typeof refresh_token !== "string" || !Number.isFinite(expires_in)) {
      throw new Error("Invalid token response.");
    }
    return { access: access_token, refresh: refresh_token, expiresAt: Date.now() + expires_in * 1e3 };
  }
  function parseCode(body) {
    const { device_code, user_code, verification_uri_complete, expires_in, interval } = JSON.parse(body) ?? {};
    if (typeof device_code !== "string" || typeof user_code !== "string" || !/^[A-Za-z0-9-]{4,16}$/.test(user_code) || typeof verification_uri_complete !== "string" || !verification_uri_complete.startsWith("https://") || !Number.isFinite(expires_in)) {
      throw new Error("Invalid link response.");
    }
    const code = /^[A-Z0-9]{8}$/.test(user_code) ? `${user_code.slice(0, 4)}-${user_code.slice(4)}` : user_code;
    return {
      device: device_code,
      shown: { code, url: verification_uri_complete },
      expiresAt: Date.now() + expires_in * 1e3,
      waitMs: Math.max(1, Number.isFinite(interval) ? interval : 5) * 1e3
    };
  }
  var DeviceLink = class {
    constructor(options) {
      this.options = options;
    }
    options;
    queue = Promise.resolve();
    get linked() {
      return this.saved() !== void 0;
    }
    async link(cancelled, onCode) {
      const { service, clientId, scope, storageKey, codeUrl, tokenUrl } = this.options;
      const link2 = await postForm(codeUrl, { client_id: clientId, scope }).then(parseCode).catch((error) => {
        throw this.codeError(error);
      });
      if (cancelled()) return;
      onCode(link2.shown);
      let { waitMs } = link2;
      while (Date.now() < link2.expiresAt) {
        await phoenix.sleep(waitMs);
        if (cancelled()) return;
        try {
          const tokens = parseTokens(await postForm(tokenUrl, { client_id: clientId, grant_type: DEVICE_GRANT, device_code: link2.device }));
          return await this.exclusive(async () => {
            const previous = this.saved();
            phoenix.storage.set(storageKey, tokens);
            return previous;
          });
        } catch (error) {
          if (cancelled()) return;
          if (!(error instanceof RequestError) || error.status >= 500 || error.code === "authorization_pending") continue;
          if (error.code === "slow_down" || error.status === 429) waitMs += 5e3;
          else if (error.code === "access_denied") throw new Error(`It was denied in ${service}. Try again if that was a mistake.`);
          else if (error.code === "expired_token") break;
          else throw new Error(`${service} couldn't finish linking. Try again.`);
        }
      }
      throw new Error("The code expired. Try again.");
    }
    accessToken(rejected) {
      const { clientId, storageKey, tokenUrl } = this.options;
      return this.exclusive(async () => {
        const tokens = this.saved();
        if (!tokens) throw new LinkRequiredError();
        if (tokens.access !== rejected && tokens.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return tokens.access;
        try {
          const renewed = parseTokens(await postForm(tokenUrl, { client_id: clientId, grant_type: "refresh_token", refresh_token: tokens.refresh }));
          phoenix.storage.set(storageKey, renewed);
          return renewed.access;
        } catch (error) {
          if (!(error instanceof RequestError) || error.code !== "invalid_grant") throw error;
          phoenix.storage.delete(storageKey);
          throw new LinkRequiredError();
        }
      });
    }
    forget() {
      return this.exclusive(async () => {
        const tokens = this.saved();
        phoenix.storage.delete(this.options.storageKey);
        return tokens;
      });
    }
    saved() {
      return phoenix.storage.get(this.options.storageKey);
    }
    exclusive(task) {
      const result = this.queue.then(task);
      this.queue = result.catch(() => void 0);
      return result;
    }
    codeError(error) {
      const { service, unsupported } = this.options;
      if (error instanceof RequestError) {
        if ([401, 404].includes(error.status) || ["invalid_client", "unauthorized_client", "invalid_scope"].includes(error.code ?? "")) return new Error(unsupported);
        if (error.status === 429) return new Error("Too many attempts. Wait a minute, then try again.");
      }
      return new Error(`${service} couldn't be reached. Try again.`);
    }
  };

  // src/link.ts
  var CLIENT_ID = "maple-rpc";
  var links = /* @__PURE__ */ new Map();
  function mapleLink(serverUrl2) {
    let link2 = links.get(serverUrl2);
    if (!link2) {
      link2 = new DeviceLink({
        service: "Maple",
        clientId: CLIENT_ID,
        scope: "offline_access listening:read",
        storageKey: `link:${serverUrl2}`,
        codeUrl: `${serverUrl2}/api/auth/device/code`,
        tokenUrl: `${serverUrl2}/api/auth/oauth2/token`,
        unsupported: "This Maple server doesn't support linking MapleRPC yet."
      });
      links.set(serverUrl2, link2);
    }
    return link2;
  }
  async function revoke(serverUrl2, tokens) {
    if (!tokens) return true;
    return postForm(`${serverUrl2}/api/auth/oauth2/revoke`, { client_id: CLIENT_ID, token_type_hint: "refresh_token", token: tokens.refresh }).then(() => true, () => false);
  }
  function isLinked(serverUrl2) {
    return mapleLink(serverUrl2).linked;
  }
  async function linkAccount(serverUrl2, cancelled, onCode) {
    await revoke(serverUrl2, await mapleLink(serverUrl2).link(cancelled, onCode));
  }
  function accessToken(serverUrl2, rejected) {
    return mapleLink(serverUrl2).accessToken(rejected);
  }
  async function unlinkAccount(serverUrl2) {
    return revoke(serverUrl2, await mapleLink(serverUrl2).forget());
  }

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

  // src/profile.ts
  var API = "https://discord.com/api/v10";
  var USER_AGENT = "MapleRPC (https://github.com/Cattn/mapleRPC, 3.2.0)";
  var SESSION_KEY = "discord-session";
  var NAME_KEY = "discord-name";
  var SETTLE_MS = 1500;
  var RENEW_MS = 10 * 6e4;
  var TIMESTAMP_SLACK_MS = 2e3;
  var buttonForms = [
    (buttons) => ({ buttons }),
    (buttons) => ({ buttons: buttons.map((button) => button.label), metadata: { button_urls: buttons.map((button) => button.url) } }),
    () => ({})
  ];
  function atLeastTwo(text2) {
    return text2?.padEnd(2, "\u200B");
  }
  function changed(previous, next) {
    const { timestamps: before, ...restBefore } = previous;
    const { timestamps: later, ...restAfter } = next;
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter)) return true;
    if (!before || !later) return before !== later;
    if (Math.abs(before.start - later.start) > TIMESTAMP_SLACK_MS) return true;
    if (before.end === void 0 || later.end === void 0) return before.end !== later.end;
    return Math.abs(before.end - later.end) > TIMESTAMP_SLACK_MS;
  }
  async function call(path, token, payload) {
    const response = await phoenix.fetch(API + path, {
      method: payload ? "POST" : "GET",
      headers: { "Authorization": `Bearer ${token}`, "User-Agent": USER_AGENT, "Content-Type": "application/json" },
      body: payload && JSON.stringify(payload),
      redirectHosts: []
    });
    const text2 = response.text();
    let body = {};
    try {
      const parsed = JSON.parse(text2);
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
    }
    return { status: response.status, text: text2, body };
  }
  var DiscordProfile = class {
    constructor(applicationId2, callbacks) {
      this.callbacks = callbacks;
      this.account = new DeviceLink({
        service: "Discord",
        clientId: applicationId2,
        scope: "openid sdk.social_layer_presence",
        storageKey: "discord",
        codeUrl: `${API}/oauth2/device/authorize`,
        tokenUrl: `${API}/oauth2/token`,
        unsupported: "Maple's Discord app doesn't allow signing in yet."
      });
    }
    callbacks;
    problem;
    account;
    wanted;
    sent;
    sentAt = 0;
    busy = false;
    stopped = false;
    form = 0;
    failures = 0;
    pausedUntil = 0;
    rejectedToken;
    get signedIn() {
      return this.account.linked;
    }
    get name() {
      return phoenix.storage.get(NAME_KEY);
    }
    async signIn(cancelled, onCode) {
      await this.account.link(cancelled, onCode);
      if (!this.signedIn) return;
      this.rejectedToken = void 0;
      this.setProblem(void 0);
      try {
        const { username } = (await call("/users/@me", await this.account.accessToken())).body;
        if (typeof username === "string") phoenix.storage.set(NAME_KEY, username);
      } catch {
        phoenix.storage.delete(NAME_KEY);
      }
      this.show(this.wanted);
    }
    async signOut() {
      await this.end();
      await this.account.forget();
      phoenix.storage.delete(NAME_KEY);
      this.setProblem(void 0);
    }
    show(activity) {
      this.wanted = activity && { ...activity, details: atLeastTwo(activity.details), state: atLeastTwo(activity.state) };
      if (!this.busy && !this.stopped && this.signedIn && this.due()) void this.run();
    }
    stop() {
      this.stopped = true;
      this.wanted = void 0;
      if (this.signedIn) void this.end();
    }
    get session() {
      return phoenix.storage.get(SESSION_KEY);
    }
    due() {
      if (!this.wanted) return this.session !== void 0;
      return !this.sent || changed(this.sent, this.wanted) || Date.now() - this.sentAt > RENEW_MS;
    }
    async run() {
      this.busy = true;
      try {
        while (!this.stopped && this.signedIn && this.due()) {
          await phoenix.sleep(Math.max(SETTLE_MS, this.pausedUntil - Date.now()));
          if (this.stopped || !this.signedIn || !this.due()) continue;
          try {
            if (this.wanted) await this.push(this.wanted);
            else await this.end();
          } catch (error) {
            if (error instanceof LinkRequiredError) {
              await this.account.forget();
              phoenix.storage.delete(SESSION_KEY);
              this.sent = void 0;
              this.callbacks.onSignedOut();
              return;
            }
            phoenix.log.warn("Updating the Discord profile failed:", error instanceof Error ? error.message : String(error));
            this.pausedUntil = Date.now() + Math.min(6e4, 5e3 * 2 ** Math.min(this.failures++, 4));
            this.setProblem("Discord couldn't be reached. Retrying\u2026");
          }
        }
      } finally {
        this.busy = false;
      }
    }
    async push(activity) {
      const token = await this.account.accessToken(this.rejectedToken);
      const { session } = this;
      const { buttons, timestamps, ...rest } = activity;
      const reply = await call("/users/@me/headless-sessions", token, {
        activities: [{
          ...rest,
          timestamps: timestamps && { start: String(timestamps.start), end: timestamps.end === void 0 ? void 0 : String(timestamps.end) },
          ...buttons.length > 0 ? buttonForms[this.form](buttons) : {}
        }],
        token: session
      });
      if (reply.status === 200 && typeof reply.body.token === "string") {
        phoenix.storage.set(SESSION_KEY, reply.body.token);
        this.rejectedToken = void 0;
        this.failures = 0;
        this.settle(activity, void 0);
        if (this.stopped || !this.signedIn) await this.end(token);
      } else if (reply.status === 401) {
        if (this.rejectedToken !== void 0 && this.rejectedToken !== token) throw new LinkRequiredError();
        this.rejectedToken = token;
      } else if (reply.status === 429) {
        this.pausedUntil = Date.now() + Math.max(1, Number(reply.body.retry_after) || 5) * 1e3;
      } else if (reply.status === 202) {
        this.pausedUntil = Date.now() + 5e3;
      } else if (reply.status < 400 || reply.status >= 500) {
        throw new Error(`HTTP ${reply.status}`);
      } else {
        phoenix.log.warn(`Discord refused the activity (HTTP ${reply.status}):`, reply.text.slice(0, 500));
        if ([400, 422].includes(reply.status) && buttons.length > 0 && this.form < buttonForms.length - 1) this.form++;
        else if (session) {
          phoenix.storage.delete(SESSION_KEY);
          this.form = 0;
        } else {
          this.form = 0;
          this.settle(activity, "Discord didn't accept this song.");
        }
      }
    }
    settle(activity, problem) {
      this.sent = activity;
      this.sentAt = Date.now();
      this.setProblem(problem);
    }
    async end(token) {
      const { session } = this;
      phoenix.storage.delete(SESSION_KEY);
      this.sent = void 0;
      if (!session) return;
      try {
        const { status: status2 } = await call("/users/@me/headless-sessions/delete", token ?? await this.account.accessToken(), { token: session });
        if (status2 >= 400 && status2 !== 404) phoenix.log.warn(`Clearing the Discord profile failed (HTTP ${status2}).`);
      } catch (error) {
        phoenix.log.warn("Clearing the Discord profile failed:", error instanceof Error ? error.message : String(error));
      }
    }
    setProblem(problem) {
      if (this.problem === problem) return;
      this.problem = problem;
      this.callbacks.onChange();
    }
  };

  // src/index.ts
  var applicationId = "1360456499263963156";
  var artworkRetryMs = 5e3;
  var notSignedIn = "Sign in so your song shows right away. Discord's page also mentions your friends list, which MapleRPC never uses.";
  var notLinked = "Link your account to show what you're listening to.";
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
  var linkCode;
  var discordCode;
  var discordProblem;
  var dismissNotice;
  var linked = false;
  var status = "Disconnected.";
  var settingsQueued = false;
  var signInAttempt = 0;
  function row(heading, body, button, onPress) {
    return { type: "button", title: button, description: `${heading}
${body}`, onPress };
  }
  function accountRows() {
    if (linkCode) {
      const code = linkCode;
      const rows2 = {
        account: row("Maple account", `Choose Allow if Maple shows the code ${code.code}.`, "Open Maple", () => openLink("Maple", code)),
        connection: row("Linking", "Waiting for you to choose Allow.", "Cancel", () => {
          disconnect();
          setStatus(notLinked);
        })
      };
      return rows2;
    }
    if (!linked) return { account: row("Maple account", status, "Link", () => void link()) };
    const rows = {
      account: row("Maple account", "Linked. MapleRPC can only see what you're listening to.", "Unlink", () => void unlink()),
      connection: row("Connection", status, "Reconnect", () => connect()),
      discord: discordRow()
    };
    return rows;
  }
  function discordRow() {
    if (discordCode) {
      const code = discordCode;
      return row("Discord profile", `Choose Authorize if Discord shows the code ${code.code}.`, "Open Discord", () => openLink("Discord", code));
    }
    if (!profile.signedIn) return row("Discord profile", discordProblem ?? notSignedIn, "Sign in", () => void signIn());
    const account = profile.name ? `Signed in as @${profile.name}.` : "Signed in.";
    return row("Discord profile", profile.problem ? `${account} ${profile.problem}` : account, "Sign out", () => void signOut());
  }
  var profile = new DiscordProfile(applicationId, {
    onChange: () => queueSettings(),
    onSignedOut() {
      discordProblem = "Discord signed MapleRPC out. Sign in again.";
      queueSettings();
      showNotice("MapleRPC was signed out of Discord", "Sign in again to keep your song on your profile.", () => void signIn());
    }
  });
  function defineSettings() {
    return phoenix.settings.define({
      ...accountRows(),
      showPresence: {
        type: "switch",
        title: "Show on your profile",
        description: "Others see what you're listening to.",
        default: true,
        onChange: () => syncProfile()
      },
      enableTimestamps: {
        type: "switch",
        title: "Show song progress on your profile",
        default: true,
        onChange: () => syncProfile()
      },
      enableButtons: {
        type: "switch",
        title: "Show a Listen on Maple button on your profile",
        default: true,
        onChange: () => syncProfile()
      },
      showPanel: {
        type: "switch",
        title: "Show the song above your name",
        description: "Only you see this.",
        default: true,
        onChange: () => drawPanel()
      },
      staleTimeout: {
        type: "slider",
        title: "Minutes before a stuck song is hidden",
        description: "If Maple stops sending updates.",
        min: 1,
        max: 30,
        step: 1,
        default: 10,
        onChange: () => refresh()
      },
      serverUrl: {
        type: "text",
        title: "Maple server",
        description: "Only change this if you host Maple yourself.",
        default: "https://api.maple.music",
        onChange: () => connect()
      }
    });
  }
  var settings = defineSettings();
  function queueSettings() {
    if (settingsQueued) return;
    settingsQueued = true;
    void Promise.resolve().then(() => {
      settingsQueued = false;
      if (!running) return;
      defineSettings();
      settings.showPanel = settings.showPanel;
    });
  }
  function setStatus(value, toast = false) {
    if (value !== status) phoenix.log.info(value);
    status = value;
    queueSettings();
    if (toast) phoenix.ui.toast(`MapleRPC: ${value}`);
  }
  function clearNotice() {
    dismissNotice?.();
    dismissNotice = void 0;
  }
  function showNotice(title, body, onPress) {
    clearNotice();
    dismissNotice = phoenix.ui.notify({ title, body, durationMs: 0, onPress });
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
    syncProfile();
  }
  function disconnect() {
    ++generation;
    connection?.stop();
    connection = void 0;
    cover = void 0;
    linkCode = void 0;
    clearNotice();
    clearPlayback();
    setStatus("Disconnected.");
  }
  function connect() {
    disconnect();
    if (!running) return;
    const attempt = generation;
    try {
      serverUrl = normalizeServerUrl(settings.serverUrl);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Invalid Maple server.", true);
      return;
    }
    linked = isLinked(serverUrl);
    if (!linked) {
      setStatus(notLinked);
      return;
    }
    const server = serverUrl;
    const current = () => running && generation === attempt;
    connection = new MapleConnection(server, (rejected) => accessToken(server, rejected), {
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
      onLinkLost() {
        if (!current()) return;
        linked = false;
        setStatus("Maple is no longer linked. Link your account again.");
        showNotice("MapleRPC isn't linked to Maple anymore", "Link your account again to keep showing your music.", () => void link());
      }
    });
    connection.start();
  }
  function openLink(service, code) {
    const choice = service === "Maple" ? "Allow" : "Authorize";
    showNotice(`Continue on ${service}'s page`, `Choose ${choice} if ${service} shows the code ${code.code}.`, () => openLink(service, code));
    try {
      if (!phoenix.ui.openUrl) throw new Error("Links can't be opened here.");
      phoenix.ui.openUrl(code.url);
    } catch {
      phoenix.ui.copy(code.url);
      phoenix.ui.toast("MapleRPC: The link is copied. Open it in your browser.");
    }
  }
  async function link() {
    if (linkCode) {
      openLink("Maple", linkCode);
      return;
    }
    disconnect();
    const attempt = generation;
    const current = () => running && generation === attempt;
    try {
      const server = normalizeServerUrl(settings.serverUrl);
      setStatus("Getting a link code from Maple\u2026");
      await linkAccount(server, () => !current(), (code) => {
        linkCode = code;
        setStatus(`Waiting for you to allow the code ${code.code} in Maple.`);
        openLink("Maple", code);
      });
      if (!current()) return;
      connect();
      phoenix.ui.toast("MapleRPC: Your Maple account is linked.");
      if (!profile.signedIn) showNotice("Show your song on your profile", "Sign in to Discord to finish setting up MapleRPC.", () => void signIn());
    } catch (error) {
      if (!current()) return;
      linkCode = void 0;
      clearNotice();
      setStatus(error instanceof Error ? error.message : "Unable to link to Maple.", true);
    }
  }
  async function unlink() {
    disconnect();
    linked = false;
    const attempt = generation;
    let revoked = false;
    try {
      revoked = await unlinkAccount(normalizeServerUrl(settings.serverUrl));
    } catch (error) {
      phoenix.log.warn("Unlinking failed:", error instanceof Error ? error.message : String(error));
    }
    if (!running || generation !== attempt) return;
    setStatus(revoked ? notLinked : "Maple couldn't be reached. Remove MapleRPC from your linked apps in Maple's settings too.", true);
  }
  async function signIn() {
    if (discordCode) {
      openLink("Discord", discordCode);
      return;
    }
    const attempt = ++signInAttempt;
    const current = () => running && signInAttempt === attempt;
    discordProblem = "Opening Discord\u2026";
    queueSettings();
    try {
      await profile.signIn(() => !current(), (code) => {
        discordCode = code;
        queueSettings();
        openLink("Discord", code);
      });
      if (!current()) return;
      discordProblem = void 0;
      phoenix.ui.toast("MapleRPC: Your song now shows on your profile.");
    } catch (error) {
      if (!current()) return;
      discordProblem = error instanceof Error ? error.message : "Unable to sign in to Discord.";
      phoenix.ui.toast(`MapleRPC: ${discordProblem}`);
    }
    discordCode = void 0;
    clearNotice();
    queueSettings();
  }
  async function signOut() {
    await profile.signOut();
    discordProblem = void 0;
    queueSettings();
  }
  function staleMs() {
    return settings.staleTimeout * 6e4;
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
    syncProfile();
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
    if (asset) target.assetId = asset;
    else target.failedAt = Date.now();
  }
  async function resolveDefaultArtwork() {
    if (defaultArtwork || defaultArtworkPending) return;
    defaultArtworkPending = true;
    defaultArtwork = await applicationAsset("maple");
    defaultArtworkPending = false;
    if (defaultArtwork) syncProfile();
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
  function profileActivity() {
    const playback = livePlayback();
    if (!playback || !settings.showPresence) return;
    const image = playback.largeImageKey === "maple" ? defaultArtwork : playback.largeImageKey;
    return {
      application_id: applicationId,
      name: "Maple",
      type: 2,
      platform: "desktop",
      status_display_type: 2,
      details: playback.title,
      state: playback.artist,
      assets: image ? { large_image: image, large_text: playback.largeImageText || playback.title } : void 0,
      timestamps: settings.enableTimestamps ? playbackTimestamps(playback) : void 0,
      buttons: settings.enableButtons ? buttonsFor(playback) : []
    };
  }
  function syncProfile() {
    profile.show(profileActivity());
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
      image: playback.largeImageKey === "maple" ? void 0 : playback.largeImageKey,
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
    else panel = phoenix.ui.addUserPanel(value);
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
  phoenix.gateway.onSend(3, (payload) => {
    const activities = Array.isArray(payload.activities) ? payload.activities.filter((item) => !(item && typeof item === "object" && item.application_id === applicationId)) : [];
    if (profile.signedIn) {
      payload.activities = activities;
      return payload;
    }
    const activity = presenceActivity();
    payload.activities = activity ? [...activities, activity] : activities;
    phoenix.log.info(activity ? `Presence update sent with Maple: ${activity.details}${activity.assets ? "" : " (no artwork yet)"}` : `Presence update sent without Maple: ${livePlayback() ? "activity turned off in settings" : "nothing playing"}`);
    return payload;
  });
  phoenix.onUnload(() => {
    running = false;
    panel = void 0;
    disconnect();
    profile.stop();
  });
  connect();
})();
