import { MAPLE_URL, parsePlayback, Playback, playbackExpiry, playbackTimestamps } from "./playback";
import { MapleConnection, normalizeServerUrl, sessionCookieHeader } from "./transport";

const applicationId = "1360456499263963156";
const artworkRetryMs = 5000;
const activitySource = "maple-rpc";
const timestampSlackMs = 2000;
const panelTitleLength = 30;
const panelSubtitleLength = 34;

interface Activity {
    application_id: string;
    name: string;
    type: number;
    status_display_type: number;
    flags: number;
    details: string;
    state?: string;
    assets?: { large_image: string; large_text: string; };
    timestamps?: { start: number; end?: number; };
    buttons?: string[];
    metadata?: { button_urls: string[]; };
}

interface Cover {
    track: string;
    url: string;
    previous?: string;
    assetId?: string;
    pending?: boolean;
    failedAt?: number;
}

let running = true;
let generation = 0;
let timerRevision = 0;
let connection: MapleConnection | undefined;
let serverUrl = "";
let currentPlayback: Playback | null = null;
let currentExpiry = 0;
let cover: Cover | undefined;
let defaultArtwork: string | undefined;
let defaultArtworkPending = false;
let panel: Phoenix.UserPanelHandle | undefined;
let ticking = false;
let panelMissingLogged = false;
let syncedActivity: Activity | undefined;
let activitySynced = false;
let syncQueued = false;
let syncFailures = 0;
let activityFieldsLogged = false;
let status = "Disconnected.";

const settings = phoenix.settings.define({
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

function setStatus(value: string, toast = false): void {
    if (value !== status) phoenix.log.info(value);
    status = value;
    if (toast) phoenix.ui.toast(`MapleRPC: ${value}`);
}

function after(ms: number, run: () => void): void {
    const revision = timerRevision;
    void phoenix.sleep(Math.max(0, Math.min(3600000, ms))).then(() => {
        if (running && revision === timerRevision) run();
    });
}

function livePlayback(): Playback | null {
    return running && currentPlayback && Date.now() < currentExpiry ? currentPlayback : null;
}

function clearPlayback(): void {
    ++timerRevision;
    currentPlayback = null;
    currentExpiry = 0;
    drawPanel();
    queueActivitySync();
}

function disconnect(): void {
    ++generation;
    connection?.stop();
    connection = undefined;
    cover = undefined;
    clearPlayback();
    setStatus("Disconnected.");
}

function connect(manual = false): void {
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
        setStatus(settings.sessionCookie.trim()
            ? "That doesn't look like a Maple session cookie. Paste the cookie's value again."
            : "Paste your Maple session cookie in MapleRPC's settings.", manual);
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
    }, settings.retryDelay * 1000);
    connection.start();
}

function staleMs(): number {
    return Math.max(1, Math.min(30, settings.staleTimeout || 10)) * 60000;
}

function refresh(): void {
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

async function externalAsset(url: string): Promise<string | undefined> {
    try {
        const response = await phoenix.discord.post(`/applications/${applicationId}/external-assets`, { urls: [url] });
        if (!response.ok) return;
        const items = response.json<unknown>();
        const path = Array.isArray(items) ? (items[0] as { external_asset_path?: unknown; } | undefined)?.external_asset_path : undefined;
        return typeof path === "string" && path ? `mp:${path}` : undefined;
    } catch {
        return;
    }
}

async function applicationAsset(name: string): Promise<string | undefined> {
    try {
        const response = await phoenix.discord.get(`/oauth2/applications/${applicationId}/assets`);
        if (!response.ok) return;
        const items = response.json<unknown>();
        if (!Array.isArray(items)) return;
        const asset = items.find(item => item && typeof item === "object" && (item as { name?: unknown; }).name === name) as { id?: unknown; } | undefined;
        return typeof asset?.id === "string" ? asset.id : undefined;
    } catch {
        return;
    }
}

function trackKey(playback: Playback): string {
    return JSON.stringify([serverUrl, playback.id, playback.title, playback.artist, playback.album]);
}

function trackArtwork(playback: Playback): void {
    const track = trackKey(playback);
    const url = playback.largeImageKey === "maple" ? undefined : playback.largeImageKey;
    if (cover?.track !== track || cover.url !== url) {
        const previous = cover?.track === track ? cover.assetId ?? cover.previous : undefined;
        cover = url ? { track, url, previous } : undefined;
    }
    if (cover && !cover.assetId) void resolveCover(cover);
    void resolveDefaultArtwork();
}

async function resolveCover(target: Cover): Promise<void> {
    if (target.pending || (target.failedAt !== undefined && Date.now() - target.failedAt < artworkRetryMs)) return;
    target.pending = true;
    const asset = await externalAsset(target.url);
    target.pending = false;
    if (asset) {
        target.assetId = asset;
        queueActivitySync();
    } else target.failedAt = Date.now();
}

async function resolveDefaultArtwork(): Promise<void> {
    if (defaultArtwork || defaultArtworkPending) return;
    defaultArtworkPending = true;
    defaultArtwork = await applicationAsset("maple");
    defaultArtworkPending = false;
    if (defaultArtwork) queueActivitySync();
}

function activityChanged(previous: Activity | undefined, next: Activity | undefined): boolean {
    if (!previous || !next) return previous !== next;
    const { timestamps: before, ...restBefore } = previous;
    const { timestamps: later, ...restAfter } = next;
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter)) return true;
    if (!before || !later) return before !== later;
    if (Math.abs(before.start - later.start) > timestampSlackMs) return true;
    if (before.end === undefined || later.end === undefined) return before.end !== later.end;
    return Math.abs(before.end - later.end) > timestampSlackMs;
}

function queueActivitySync(): void {
    if (syncQueued || syncFailures >= 3 || typeof phoenix.discord?.command !== "function") return;
    syncQueued = true;
    void phoenix.sleep(500).then(syncActivity);
}

function activitySetter(): ((activity: Activity | null) => Promise<void>) | undefined {
    const discord = phoenix.discord as Phoenix.Discord & { setActivity?(activity: Activity | null): Promise<void>; };
    return typeof discord.setActivity === "function" ? activity => discord.setActivity!(activity) : undefined;
}

async function syncActivity(): Promise<void> {
    syncQueued = false;
    const activity = running ? presenceActivity() : undefined;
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
            const local = await phoenix.discord.command<{ activities?: Record<string, unknown>[]; }>("get_local_presence", {});
            const kept = local?.activities?.find(item => item.application_id === applicationId);
            phoenix.log.info(kept
                ? `Discord kept these activity fields: ${Object.keys(kept).sort().join(", ")}`
                : "Discord's local presence doesn't list the Maple activity.");
        }
    } catch (error) {
        activitySynced = false;
        syncFailures++;
        phoenix.log.warn(`Setting the Discord activity failed${syncFailures >= 3 ? "; falling back to presence updates Discord sends" : ""}:`,
            error instanceof Error ? error.message : String(error));
    }
}

function buttonsFor(playback: Playback): { label: string; url: string; }[] {
    return [{ label: "Listen on Maple", url: MAPLE_URL }, ...playback.buttons];
}

function presenceActivity(): Activity | undefined {
    const playback = livePlayback();
    if (!playback || !settings.showPresence) return;
    const activity: Activity = {
        application_id: applicationId,
        name: "Maple",
        type: 2,
        status_display_type: 2,
        flags: 1,
        details: playback.title,
        state: playback.artist,
        timestamps: settings.enableTimestamps ? playbackTimestamps(playback) : undefined
    };
    if (settings.enableButtons) {
        const buttons = buttonsFor(playback);
        activity.buttons = buttons.map(button => button.label);
        activity.metadata = { button_urls: buttons.map(button => button.url) };
    }
    const playbackCover = cover?.track === trackKey(playback) ? cover : undefined;
    const image = playbackCover?.assetId ?? playbackCover?.previous ?? defaultArtwork;
    if (image) activity.assets = { large_image: image, large_text: playback.largeImageText || playback.title };
    return activity;
}

function formatTime(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const secs = String(total % 60).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}` : `${minutes}:${secs}`;
}

function truncate(text: string, limit: number): string {
    const characters = Array.from(text);
    return characters.length <= limit ? text : `${characters.slice(0, limit - 3).join("").trimEnd()}...`;
}

function panelFor(playback: Playback): Phoenix.UserPanel {
    const value: Phoenix.UserPanel = {
        title: truncate(playback.title, panelTitleLength),
        subtitle: playback.artist === undefined ? undefined : truncate(playback.artist, panelSubtitleLength)
    };
    const timestamps = playbackTimestamps(playback);
    if (timestamps?.end !== undefined && timestamps.end > timestamps.start) {
        const length = timestamps.end - timestamps.start;
        const elapsed = Math.min(length, Math.max(0, Date.now() - timestamps.start));
        value.progress = { value: elapsed / length, start: formatTime(elapsed), end: formatTime(length) };
    }
    if (phoenix.ui.openUrl && playback.buttons.length > 0) {
        value.buttons = playback.buttons.map(button => ({
            label: button.label,
            onPress: () => {
                try { phoenix.ui.openUrl?.(button.url); } catch { phoenix.ui.toast("Unable to open that link."); }
            }
        }));
    }
    return value;
}

function drawPanel(): void {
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

async function tickPanel(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
        while (running) {
            await phoenix.sleep(1000);
            const playback = settings.showPanel ? livePlayback() : null;
            if (!playback || playback.position === undefined) break;
            panel?.update(panelFor(playback));
        }
    } finally {
        ticking = false;
    }
}

if (typeof phoenix.gateway?.onSend === "function") {
    phoenix.gateway.onSend(3, payload => {
        if (syncFailures < 3 && typeof phoenix.discord?.command === "function") return;
        const activities = Array.isArray(payload.activities)
            ? payload.activities.filter(item => !(item && typeof item === "object" && (item as { application_id?: unknown; }).application_id === applicationId))
            : [];
        const activity = presenceActivity();
        payload.activities = activity ? [...activities, activity] : activities;
        phoenix.log.info(activity
            ? `Presence update sent with Maple: ${activity.details}${activity.assets ? "" : " (no artwork yet)"}`
            : `Presence update sent without Maple: ${livePlayback() ? "activity turned off in settings" : "nothing playing"}`);
        return payload;
    });
    phoenix.log.info("Watching outgoing presence updates.");
} else {
    phoenix.log.warn("This client can't rewrite presence updates; only the now playing panel is available.");
}

async function watchAccount(): Promise<void> {
    let accountId: string | undefined;
    while (running) {
        await phoenix.sleep(5000);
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
    panel = undefined;
    disconnect();
    if (activitySynced && syncedActivity && !activitySetter() &&typeof phoenix.discord?.command === "function") {
        void phoenix.discord.command("set_activity", { source: activitySource })
            .then(() => phoenix.discord.command("publish_presence", {}))
            .catch(() => undefined);
    }
});

connect();
