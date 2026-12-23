const MAX_RESPONSE_LENGTH = 256 * 1024;
const IDLE_POLL_MS = 10000;

export function normalizeServerUrl(value: string): string {
    const match = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)(\/[^\s?#@]*)?$/i.exec(value.trim());
    if (!match) throw new Error("Use an HTTPS Maple API URL without credentials, a query, or a fragment.");
    return `https://${match[1].toLowerCase()}${match[2] ?? ""}`.replace(/\/+$/, "");
}

export class RequestError extends Error {
    constructor(readonly status: number, readonly code?: string) {
        super(`Request failed (HTTP ${status}).`);
    }
}

export class LinkRequiredError extends Error { }

class TokenRejectedError extends Error { }

class IdlePollExpired extends Error { }

interface Callbacks {
    onUpdate(data: unknown): void;
    onDisconnect(): void;
    onStatus(status: string): void;
    onLinkLost(): void;
}

function describe(error: unknown): string {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function randomToken(): string {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function errorCode(body: string): string | undefined {
    try {
        const code = JSON.parse(body)?.error;
        return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
    } catch {
        return;
    }
}

export async function send(url: string, init: Phoenix.FetchInit = {}): Promise<string> {
    const response = await phoenix.fetch(url, {
        ...init,
        headers: { "Cache-Control": "no-store", ...init.headers },
        redirectHosts: []
    });
    const text = response.text();
    if (text.length > MAX_RESPONSE_LENGTH) throw new Error("The response is too large.");
    if (!response.ok) throw new RequestError(response.status, errorCode(text));
    return text;
}

export class MapleConnection {
    private stopped = false;
    private rejectedToken: string | undefined;

    constructor(private serverUrl: string, private getToken: (rejected?: string) => Promise<string>, private callbacks: Callbacks, private retryMs = 5000) {
        this.retryMs = Math.max(1000, Math.min(30000, retryMs || 5000));
    }

    start(): void {
        void this.run();
    }

    stop(): void {
        this.stopped = true;
    }

    private async run(): Promise<void> {
        let failures = 0;
        let resumed = false;
        while (!this.stopped) {
            if (!resumed) this.callbacks.onStatus("Connecting to Maple…");
            try {
                await this.session(resumed, () => { failures = 0; });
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
                this.callbacks.onStatus("Maple connection lost. Retrying…");
            }
            if (this.stopped) return;
            await phoenix.sleep(Math.min(30000, this.retryMs * 2 ** Math.min(failures++, 5)));
        }
    }

    private async session(resumed: boolean, onConnect: () => void): Promise<void> {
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
        const sendPacket = async (packet: string) => {
            const headers = { "Content-Type": "text/plain;charset=UTF-8" };
            if (await send(pollUrl(), { method: "POST", headers, body: packet }) !== "ok") throw new Error("Invalid Engine.IO acknowledgement.");
        };
        await sendPacket("40");
        let connected = false;
        const connectDeadline = Date.now() + 15000;
        while (!this.stopped) {
            if (!connected && Date.now() > connectDeadline) throw new Error("Maple did not accept the connection.");
            const startedAt = Date.now();
            let body: string;
            try {
                body = await send(pollUrl());
            } catch (error) {
                if (connected && !(error instanceof RequestError) && Date.now() - startedAt >= IDLE_POLL_MS) throw new IdlePollExpired();
                throw error;
            }
            if (this.stopped) return;
            for (const packet of body.split("\x1e")) {
                if (this.stopped) return;
                if (packet === "2") {
                    await sendPacket("3");
                } else if (packet === "1" || packet === "41") {
                    throw new Error("Maple closed the connection.");
                } else if (packet.startsWith("44")) {
                    if (!packet.includes("Invalid session")) throw new Error("Maple refused the connection.");
                    if (this.rejectedToken !== undefined && this.rejectedToken !== token) throw new LinkRequiredError();
                    this.rejectedToken = token;
                    throw new TokenRejectedError();
                } else if (packet.startsWith("40")) {
                    if (connected) throw new Error("Duplicate Socket.IO connection.");
                    const namespace = JSON.parse(packet.slice(2));
                    if (typeof namespace?.sid !== "string") throw new Error("Invalid Socket.IO connection.");
                    connected = true;
                    this.rejectedToken = undefined;
                    onConnect();
                    if (!resumed) this.callbacks.onStatus("Connected. Waiting for Maple playback…");
                } else if (packet.startsWith("42")) {
                    const match = /^42(?:\d+)?(\[.*\])$/s.exec(packet);
                    if (!connected || !match) throw new Error("Invalid Socket.IO event.");
                    const event: unknown = JSON.parse(match[1]);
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
}
