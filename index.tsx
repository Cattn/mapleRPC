/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings, Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType } from "@utils/types";
import { ApplicationAssetUtils, FluxDispatcher, React, useEffect, useState } from "@webpack/common";

import { accessToken, isLinked, linkAccount, LinkCode, unlinkAccount } from "./link";
import { MAPLE_URL, parsePlayback, Playback, playbackExpiry, playbackTimestamps } from "./playback";
import { MapleConnection, normalizeServerUrl } from "./transport";

const applicationId = "1360456499263963156";
const artworkWaitMs = 30000;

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

interface ConnectionState {
    status: string;
    linked: boolean;
    linking: boolean;
    code?: LinkCode;
}

let running = false;
let generation = 0;
let renderRevision = 0;
let connection: MapleConnection | undefined;
let linkController: AbortController | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let artworkRetryTimer: ReturnType<typeof setTimeout> | undefined;
let artworkFallbackTimer: ReturnType<typeof setTimeout> | undefined;
let artworkDeadline = 0;
let artworkTrack: string | undefined;
let defaultArtwork: Promise<string | undefined> | undefined;
let currentPlayback: Playback | null = null;
let artwork: { track: string; url: string; previous?: string; assetId?: string; asset?: Promise<string | undefined>; } | undefined;
let state: ConnectionState = { status: "Disconnected.", linked: false, linking: false };
const stateListeners = new Set<(state: ConnectionState) => void>();

function setState(change: Partial<ConnectionState>): void {
    state = { ...state, ...change };
    stateListeners.forEach(listener => listener(state));
}

function setStatus(status: string): void {
    setState({ status });
}

function setActivity(activity: Activity | null): void {
    FluxDispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", activity, socketId: "MapleRPC" });
}

function clearPlayback(): void {
    ++renderRevision;
    clearTimeout(expiryTimer);
    clearTimeout(artworkRetryTimer);
    clearTimeout(artworkFallbackTimer);
    artworkTrack = undefined;
    artworkDeadline = 0;
    currentPlayback = null;
    setActivity(null);
}

function disconnect(): void {
    ++generation;
    linkController?.abort();
    linkController = undefined;
    connection?.stop();
    connection = undefined;
    artwork = undefined;
    clearPlayback();
    setState({ status: "Disconnected.", linking: false, code: undefined });
}

async function ensureConnectSrcAllowed(serverUrl: string): Promise<void> {
    if (IS_WEB) return;
    const { origin } = new URL(serverUrl);
    if (await VencordNative.csp.isDomainAllowed(origin, ["connect-src"])) return;
    const result = await VencordNative.csp.requestAddOverride(origin, ["connect-src"], "MapleRPC");
    throw new Error(result === "ok" ? "Restart Discord to apply Maple's connection permission, then link your account." : "Maple's connection permission was not granted.");
}

async function connect(link = false): Promise<void> {
    if (!running) {
        setStatus("Enable MapleRPC before connecting.");
        return;
    }
    disconnect();
    const attempt = generation;
    const current = () => running && generation === attempt;
    const controller = new AbortController();
    linkController = controller;
    try {
        const serverUrl = normalizeServerUrl(settings.store.serverUrl);
        if (link) setState({ linking: true, status: "Getting a link code from Maple…" });
        await ensureConnectSrcAllowed(serverUrl);
        if (!current()) return;
        if (link) {
            await linkAccount(serverUrl, controller.signal, code => {
                setState({ code, status: "Choose Allow on the Maple page that opened in your browser." });
                void VencordNative.native.openExternal(code.url);
            });
        }
        const linked = await isLinked(serverUrl);
        if (!current()) return;
        setState({ linked, linking: false, code: undefined });
        if (!linked) {
            setStatus("Link your Maple account to get started.");
            return;
        }
        connection = new MapleConnection(serverUrl, rejected => accessToken(serverUrl, rejected), {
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
                void updatePresence();
            },
            onDisconnect() {
                if (current()) clearPlayback();
            },
            onStatus(value) {
                if (current()) setStatus(value);
            },
            onLinkLost() {
                if (current()) setState({ linked: false, status: "MapleRPC is no longer linked to Maple. Link your account again." });
            }
        }, settings.store.refreshInterval * 1000);
        connection.start();
    } catch (error) {
        if (!current()) return;
        clearPlayback();
        setState({
            linking: false,
            code: undefined,
            status: error instanceof Error ? error.message : "Unable to connect to Maple."
        });
    } finally {
        if (linkController === controller) linkController = undefined;
    }
}

async function unlink(): Promise<void> {
    disconnect();
    const attempt = generation;
    setState({ linked: false, status: "Unlinking from Maple…" });
    let revoked = false;
    try {
        revoked = await unlinkAccount(normalizeServerUrl(settings.store.serverUrl));
    } catch { }
    if (generation !== attempt) return;
    setStatus(revoked ? "Unlinked from Maple." : "Maple couldn't be reached. Remove MapleRPC from your linked apps in Maple's settings too.");
}

async function loadLinked(): Promise<void> {
    try {
        setState({ linked: await isLinked(normalizeServerUrl(settings.store.serverUrl)) });
    } catch { return; }
}

function LinkSettings() {
    const [{ status, linked, linking, code }, setCurrent] = useState(state);
    useEffect(() => {
        stateListeners.add(setCurrent);
        setCurrent(state);
        void loadLinked();
        return () => { stateListeners.delete(setCurrent); };
    }, []);
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Paragraph>{status}</Paragraph>
            {code && <Paragraph>Only allow it if Maple shows the code <strong>{code.code}</strong>.</Paragraph>}
            <div style={{ display: "flex", gap: 8 }}>
                {linking && <>
                    {code && <Button onClick={() => void VencordNative.native.openExternal(code.url)}>Open Maple</Button>}
                    <Button variant="secondary" onClick={disconnect}>Cancel</Button>
                </>}
                {!linking && !linked && <Button onClick={() => void connect(true)}>Link Maple account</Button>}
                {!linking && linked && <>
                    <Button onClick={() => void connect()}>Reconnect</Button>
                    <Button variant="secondary" onClick={disconnect}>Disconnect</Button>
                    <Button variant="dangerSecondary" onClick={() => void unlink()}>Unlink</Button>
                </>}
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    serverUrl: {
        type: OptionType.STRING,
        description: "Maple API server URL (HTTPS)",
        default: "https://api.maple.music",
        restartNeeded: true,
        isValid: value => {
            if (typeof value !== "string") return false;
            try { normalizeServerUrl(value); return true; }
            catch { return "Enter an HTTPS API URL without credentials, query parameters, or a fragment."; }
        }
    },
    link: {
        type: OptionType.COMPONENT,
        component: LinkSettings
    },
    autoConnect: {
        type: OptionType.BOOLEAN,
        description: "Connect to Maple on startup",
        default: true
    },
    refreshInterval: {
        type: OptionType.SLIDER,
        description: "Initial connection retry delay (seconds; backs off to 30 seconds)",
        markers: [1, 2, 3, 5, 10, 15],
        default: 5,
        restartNeeded: true
    },
    staleTimeout: {
        type: OptionType.SLIDER,
        description: "Clear playback after this many minutes without a Maple playback update. Legacy Maple only updates on track changes.",
        markers: [1, 3, 5, 10, 15, 30],
        default: 10,
        onChange: () => { void updatePresence(); }
    },
    enableTimestamps: {
        type: OptionType.BOOLEAN,
        description: "Show timestamps when Maple supplies an actual playback position",
        default: true,
        onChange: () => { void updatePresence(); }
    },
    enableButtons: {
        type: OptionType.BOOLEAN,
        description: "Show Listen on Maple and a valid additional link",
        default: true,
        onChange: () => { void updatePresence(); }
    }
});

async function updatePresence(): Promise<void> {
    const revision = ++renderRevision;
    const playback = currentPlayback;
    clearTimeout(expiryTimer);
    clearTimeout(artworkRetryTimer);
    clearTimeout(artworkFallbackTimer);
    if (!running || !playback) return;
    const staleMs = Math.max(1, Math.min(30, settings.store.staleTimeout || 10)) * 60000;
    const expiresAt = playbackExpiry(playback, staleMs);
    if (Date.now() >= expiresAt) {
        clearPlayback();
        setStatus("Connected. Playback expired; waiting for a fresh update.");
        return;
    }
    // Arm expiry before artwork fetching, which can be slow or fail.
    expiryTimer = setTimeout(() => {
        if (currentPlayback === playback) {
            clearPlayback();
            setStatus("Connected. Playback expired; waiting for a fresh update.");
        }
    }, expiresAt - Date.now());
    const activity: Activity = {
        application_id: applicationId,
        name: "Maple",
        type: 2,
        // Show the song title from details in Discord's member list.
        status_display_type: 2,
        flags: 1,
        details: playback.title,
        state: playback.artist,
        timestamps: settings.store.enableTimestamps ? playbackTimestamps(playback) : undefined
    };
    if (settings.store.enableButtons) {
        const buttons = [{ label: "Listen on Maple", url: MAPLE_URL }, ...playback.buttons];
        activity.buttons = buttons.map(button => button.label);
        activity.metadata = { button_urls: buttons.map(button => button.url) };
    }
    const track = JSON.stringify([settings.store.serverUrl, playback.id, playback.title, playback.artist, playback.album]);
    if (artworkTrack !== track) {
        setActivity(null);
        artworkTrack = track;
        artworkDeadline = Date.now() + artworkWaitMs;
    }
    const url = playback.largeImageKey === "maple" ? undefined : playback.largeImageKey;
    if (artwork?.url !== url) {
        artwork = url ? { track, url, previous: artwork?.track === track ? artwork.assetId ?? artwork.previous : undefined } : undefined;
    }
    const cover = artwork;
    const isCurrent = () => running && revision === renderRevision && currentPlayback === playback && Date.now() < expiresAt;
    const showArtwork = (asset: string) => {
        clearTimeout(artworkFallbackTimer);
        activity.assets = { large_image: asset, large_text: playback.largeImageText || playback.title };
        setActivity(activity);
        setStatus("Connected. Receiving playback.");
    };
    // Progress/settings updates must reuse a resolved cover before considering fallback.
    if (cover?.assetId) {
        showArtwork(cover.assetId);
        return;
    }
    const showFallback = () => {
        if (!isCurrent() || cover?.assetId) return;
        setActivity(activity);
        setStatus("Connected. Artwork unavailable; showing playback.");
        defaultArtwork ??= Promise.resolve().then(() => ApplicationAssetUtils.fetchAssetIds(applicationId, ["maple"]))
            .then(ids => ids[0] as string | undefined).catch(() => undefined);
        void defaultArtwork.then(asset => {
            if (!asset || !isCurrent() || cover?.assetId) return;
            activity.assets = { large_image: asset, large_text: playback.largeImageText || playback.title };
            setActivity(activity);
        });
    };
    if (cover?.previous) showArtwork(cover.previous);
    else if (Date.now() >= artworkDeadline) showFallback();
    else artworkFallbackTimer = setTimeout(showFallback, artworkDeadline - Date.now());
    if (!cover) return;
    cover.asset ??= Promise.resolve().then(() => ApplicationAssetUtils.fetchAssetIds(applicationId, [cover.url]))
        .then(ids => ids[0] as string | undefined)
        .catch(() => undefined)
        .then(asset => {
            if (asset) cover.assetId = asset;
            else cover.asset = undefined;
            return asset;
        });
    const asset = await cover.asset;
    if (!isCurrent()) return;
    if (!asset) {
        if (Date.now() < artworkDeadline) {
            setStatus("Connected. Waiting for album artwork.");
            artworkRetryTimer = setTimeout(() => { void updatePresence(); }, 5000);
        } else if (!cover.previous) showFallback();
        return;
    }
    showArtwork(asset);
}

export default definePlugin({
    name: "MapleRPC",
    description: "Displays your Maple playback as a Discord listening activity.",
    authors: [{ name: "Cattn", id: 523927057722376204n }],
    settings,
    start() {
        // Remove the old plaintext password from live settings, including future exports/syncs.
        delete Settings.plugins.MapleRPC.password;
        running = true;
        if (settings.store.autoConnect) void connect();
    },
    stop() {
        running = false;
        disconnect();
    }
});
