export const MAPLE_URL = "https://play.maple.music/";

export interface Playback {
    title: string;
    artist?: string;
    album?: string;
    id: string;
    largeImageKey: string;
    largeImageText?: string;
    position?: number;
    duration?: number;
    playbackRate: number;
    receivedAt: number;
    buttons: { label: string; url: string; }[];
}

const HTTPS_URL = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)([/?#][^\s]*)?$/i;

export function httpsUrl(value: unknown): { href: string; host: string; rest: string; } | undefined {
    if (typeof value !== "string" || value.length > 2048) return;
    const match = HTTPS_URL.exec(value);
    if (!match) return;
    const host = match[1].toLowerCase();
    const rest = match[2] === undefined || !match[2].startsWith("/") ? `/${match[2] ?? ""}` : match[2];
    return { href: `https://${host}${rest}`, host: host.replace(/:443$/, ""), rest };
}

function text(value: unknown, limit = 128): string | undefined {
    if (typeof value !== "string") return;
    return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, limit) || undefined;
}

function seconds(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86400 ? value : undefined;
}

function artworkKey(value: unknown): string | undefined {
    if (value === "maple") return value;
    return httpsUrl(value)?.href;
}

export function safeButtonUrl(value: unknown): string | undefined {
    const url = httpsUrl(value);
    if (!url) return;
    if (["maple.kolf.pro", "maple.music"].includes(url.host)) return MAPLE_URL + url.rest.slice(1);
    return url.href;
}

export function parsePlayback(value: unknown, now = Date.now()): Playback | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const data = value as Record<string, unknown>;
    if (data.playing !== true) return null;
    const title = text(data.title);
    const id = typeof data.id === "string" && /^[\w-]{1,256}$/.test(data.id) ? data.id : undefined;
    const largeImageKey = artworkKey(data.largeImageKey);
    const position = seconds(data.position);
    const duration = seconds(data.duration);
    const { playbackRate } = data;
    if (!title || !id || !largeImageKey) return null;
    if (data.duration !== null && (duration === undefined || duration === 0 || (position !== undefined && position >= duration))) return null;
    if (typeof playbackRate !== "number" || !Number.isFinite(playbackRate) || playbackRate <= 0 || playbackRate > 16) return null;
    const buttons: Playback["buttons"] = [];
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

export function playbackExpiry(playback: Playback, staleMs: number): number {
    const staleAt = playback.receivedAt + staleMs;
    if (playback.position === undefined || playback.duration === undefined) return staleAt;
    return Math.min(staleAt, playback.receivedAt + (playback.duration - playback.position) / playback.playbackRate * 1000);
}

export function playbackTimestamps(playback: Playback): { start: number; end?: number; } | undefined {
    if (playback.position === undefined) return;
    const start = playback.receivedAt - playback.position / playback.playbackRate * 1000;
    return {
        start: Math.round(start),
        end: playback.duration === undefined ? undefined : Math.round(start + playback.duration / playback.playbackRate * 1000)
    };
}
