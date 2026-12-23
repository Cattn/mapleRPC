import { accessToken, isLinked, linkAccount, unlinkAccount } from "./link";
import { LinkCode } from "./oauth";
import { MAPLE_URL, parsePlayback, Playback, playbackExpiry, playbackTimestamps } from "./playback";
import { DiscordProfile, ProfileActivity } from "./profile";
import { MapleConnection, normalizeServerUrl } from "./transport";

const applicationId = "1360456499263963156";
const artworkRetryMs = 5000;
const notSignedIn = "Sign in so your song shows right away. Discord's page also mentions your friends list, which MapleRPC never uses.";
const notLinked = "Link your account to show what you're listening to.";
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
let linkCode: LinkCode | undefined;
let discordCode: LinkCode | undefined;
let discordProblem: string | undefined;
let dismissNotice: (() => void) | undefined;
let linked = false;
let status = "Disconnected.";
let settingsQueued = false;
let signInAttempt = 0;

interface ButtonRow {
    type: "button";
    title: string;
    description: string;
    onPress(): void;
}

function row(heading: string, body: string, button: string, onPress: () => void): ButtonRow {
    return { type: "button", title: button, description: `${heading}\n${body}`, onPress };
}

function accountRows(): { account: ButtonRow; } {
    if (linkCode) {
        const code = linkCode;
        const rows = {
            account: row("Maple account", `Choose Allow if Maple shows the code ${code.code}.`, "Open Maple", () => openLink("Maple", code)),
            connection: row("Linking", "Waiting for you to choose Allow.", "Cancel", () => {
                disconnect();
                setStatus(notLinked);
            })
        };
        return rows;
    }
    if (!linked) return { account: row("Maple account", status, "Link", () => void link()) };
    const rows = {
        account: row("Maple account", "Linked. MapleRPC can only see what you're listening to.", "Unlink", () => void unlink()),
        connection: row("Connection", status, "Reconnect", () => connect()),
        discord: discordRow()
    };
    return rows;
}

function discordRow(): ButtonRow {
    if (discordCode) {
        const code = discordCode;
        return row("Discord profile", `Choose Authorize if Discord shows the code ${code.code}.`, "Open Discord", () => openLink("Discord", code));
    }
    if (!profile.signedIn) return row("Discord profile", discordProblem ?? notSignedIn, "Sign in", () => void signIn());
    const account = profile.name ? `Signed in as @${profile.name}.` : "Signed in.";
    return row("Discord profile", profile.problem ? `${account} ${profile.problem}` : account, "Sign out", () => void signOut());
}

const profile = new DiscordProfile(applicationId, {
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

const settings = defineSettings();

function queueSettings(): void {
    if (settingsQueued) return;
    settingsQueued = true;
    void Promise.resolve().then(() => {
        settingsQueued = false;
        if (!running) return;
        defineSettings();
        settings.showPanel = settings.showPanel;
    });
}

function setStatus(value: string, toast = false): void {
    if (value !== status) phoenix.log.info(value);
    status = value;
    queueSettings();
    if (toast) phoenix.ui.toast(`MapleRPC: ${value}`);
}

function clearNotice(): void {
    dismissNotice?.();
    dismissNotice = undefined;
}

function showNotice(title: string, body: string, onPress: () => void): void {
    clearNotice();
    dismissNotice = phoenix.ui.notify({ title, body, durationMs: 0, onPress });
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
    syncProfile();
}

function disconnect(): void {
    ++generation;
    connection?.stop();
    connection = undefined;
    cover = undefined;
    linkCode = undefined;
    clearNotice();
    clearPlayback();
    setStatus("Disconnected.");
}

function connect(): void {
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
    connection = new MapleConnection(server, rejected => accessToken(server, rejected), {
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

function openLink(service: "Maple" | "Discord", code: LinkCode): void {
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

async function link(): Promise<void> {
    if (linkCode) {
        openLink("Maple", linkCode);
        return;
    }
    disconnect();
    const attempt = generation;
    const current = () => running && generation === attempt;
    try {
        const server = normalizeServerUrl(settings.serverUrl);
        setStatus("Getting a link code from Maple…");
        await linkAccount(server, () => !current(), code => {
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
        linkCode = undefined;
        clearNotice();
        setStatus(error instanceof Error ? error.message : "Unable to link to Maple.", true);
    }
}

async function unlink(): Promise<void> {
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

async function signIn(): Promise<void> {
    if (discordCode) {
        openLink("Discord", discordCode);
        return;
    }
    const attempt = ++signInAttempt;
    const current = () => running && signInAttempt === attempt;
    discordProblem = "Opening Discord…";
    queueSettings();
    try {
        await profile.signIn(() => !current(), code => {
            discordCode = code;
            queueSettings();
            openLink("Discord", code);
        });
        if (!current()) return;
        discordProblem = undefined;
        phoenix.ui.toast("MapleRPC: Your song now shows on your profile.");
    } catch (error) {
        if (!current()) return;
        discordProblem = error instanceof Error ? error.message : "Unable to sign in to Discord.";
        phoenix.ui.toast(`MapleRPC: ${discordProblem}`);
    }
    discordCode = undefined;
    clearNotice();
    queueSettings();
}

async function signOut(): Promise<void> {
    await profile.signOut();
    discordProblem = undefined;
    queueSettings();
}

function staleMs(): number {
    return settings.staleTimeout * 60000;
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
    syncProfile();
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
    if (asset) target.assetId = asset;
    else target.failedAt = Date.now();
}

async function resolveDefaultArtwork(): Promise<void> {
    if (defaultArtwork || defaultArtworkPending) return;
    defaultArtworkPending = true;
    defaultArtwork = await applicationAsset("maple");
    defaultArtworkPending = false;
    if (defaultArtwork) syncProfile();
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

function profileActivity(): ProfileActivity | undefined {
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
        assets: image ? { large_image: image, large_text: playback.largeImageText || playback.title } : undefined,
        timestamps: settings.enableTimestamps ? playbackTimestamps(playback) : undefined,
        buttons: settings.enableButtons ? buttonsFor(playback) : []
    };
}

function syncProfile(): void {
    profile.show(profileActivity());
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
        image: playback.largeImageKey === "maple" ? undefined : playback.largeImageKey,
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
    else panel = phoenix.ui.addUserPanel(value);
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

phoenix.gateway.onSend(3, payload => {
    const activities = Array.isArray(payload.activities)
        ? payload.activities.filter(item => !(item && typeof item === "object" && (item as { application_id?: unknown; }).application_id === applicationId))
        : [];
    if (profile.signedIn) {
        payload.activities = activities;
        return payload;
    }
    const activity = presenceActivity();
    payload.activities = activity ? [...activities, activity] : activities;
    phoenix.log.info(activity
        ? `Presence update sent with Maple: ${activity.details}${activity.assets ? "" : " (no artwork yet)"}`
        : `Presence update sent without Maple: ${livePlayback() ? "activity turned off in settings" : "nothing playing"}`);
    return payload;
});

phoenix.onUnload(() => {
    running = false;
    panel = undefined;
    disconnect();
    profile.stop();
});

connect();
