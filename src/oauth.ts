import { LinkRequiredError, RequestError, send } from "./transport";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const EXPIRY_MARGIN_MS = 60000;

export interface Tokens {
    access: string;
    refresh: string;
    expiresAt: number;
}

export interface LinkCode {
    code: string;
    url: string;
}

export interface LinkOptions {
    service: string;
    clientId: string;
    scope: string;
    storageKey: string;
    codeUrl: string;
    tokenUrl: string;
    unsupported: string;
}

export function postForm(url: string, body: Record<string, string>): Promise<string> {
    return send(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: Object.entries(body).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")
    });
}

function parseTokens(body: string): Tokens {
    const { access_token, refresh_token, expires_in } = JSON.parse(body) ?? {};
    if (typeof access_token !== "string" || typeof refresh_token !== "string" || !Number.isFinite(expires_in)) {
        throw new Error("Invalid token response.");
    }
    return { access: access_token, refresh: refresh_token, expiresAt: Date.now() + expires_in * 1000 };
}

function parseCode(body: string) {
    const { device_code, user_code, verification_uri_complete, expires_in, interval } = JSON.parse(body) ?? {};
    if (typeof device_code !== "string" || typeof user_code !== "string" || !/^[A-Za-z0-9-]{4,16}$/.test(user_code)
        || typeof verification_uri_complete !== "string" || !verification_uri_complete.startsWith("https://")
        || !Number.isFinite(expires_in)) {
        throw new Error("Invalid link response.");
    }
    const code = /^[A-Z0-9]{8}$/.test(user_code) ? `${user_code.slice(0, 4)}-${user_code.slice(4)}` : user_code;
    return {
        device: device_code,
        shown: { code, url: verification_uri_complete },
        expiresAt: Date.now() + expires_in * 1000,
        waitMs: Math.max(1, Number.isFinite(interval) ? interval : 5) * 1000
    };
}

export class DeviceLink {
    private queue: Promise<unknown> = Promise.resolve();

    constructor(private options: LinkOptions) { }

    get linked(): boolean {
        return this.saved() !== undefined;
    }

    async link(cancelled: () => boolean, onCode: (code: LinkCode) => void): Promise<Tokens | undefined> {
        const { service, clientId, scope, storageKey, codeUrl, tokenUrl } = this.options;
        const link = await postForm(codeUrl, { client_id: clientId, scope }).then(parseCode).catch(error => { throw this.codeError(error); });
        if (cancelled()) return;
        onCode(link.shown);
        let { waitMs } = link;
        while (Date.now() < link.expiresAt) {
            await phoenix.sleep(waitMs);
            if (cancelled()) return;
            try {
                const tokens = parseTokens(await postForm(tokenUrl, { client_id: clientId, grant_type: DEVICE_GRANT, device_code: link.device }));
                return await this.exclusive(async () => {
                    const previous = this.saved();
                    phoenix.storage.set(storageKey, tokens);
                    return previous;
                });
            } catch (error) {
                if (cancelled()) return;
                if (!(error instanceof RequestError) || error.status >= 500 || error.code === "authorization_pending") continue;
                if (error.code === "slow_down" || error.status === 429) waitMs += 5000;
                else if (error.code === "access_denied") throw new Error(`It was denied in ${service}. Try again if that was a mistake.`);
                else if (error.code === "expired_token") break;
                else throw new Error(`${service} couldn't finish linking. Try again.`);
            }
        }
        throw new Error("The code expired. Try again.");
    }

    accessToken(rejected?: string): Promise<string> {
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

    forget(): Promise<Tokens | undefined> {
        return this.exclusive(async () => {
            const tokens = this.saved();
            phoenix.storage.delete(this.options.storageKey);
            return tokens;
        });
    }

    private saved(): Tokens | undefined {
        return phoenix.storage.get<Tokens>(this.options.storageKey);
    }

    private exclusive<T>(task: () => Promise<T>): Promise<T> {
        const result = this.queue.then(task);
        this.queue = result.catch(() => undefined);
        return result;
    }

    private codeError(error: unknown): Error {
        const { service, unsupported } = this.options;
        if (error instanceof RequestError) {
            if ([401, 404].includes(error.status) || ["invalid_client", "unauthorized_client", "invalid_scope"].includes(error.code ?? "")) return new Error(unsupported);
            if (error.status === 429) return new Error("Too many attempts. Wait a minute, then try again.");
        }
        return new Error(`${service} couldn't be reached. Try again.`);
    }
}
