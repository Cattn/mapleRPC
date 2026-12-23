import { DeviceLink, LinkCode } from "./oauth";
import { LinkRequiredError } from "./transport";

const API = "https://discord.com/api/v10";
const USER_AGENT = "MapleRPC (https://github.com/Cattn/mapleRPC, 3.2.0)";
const SESSION_KEY = "discord-session";
const NAME_KEY = "discord-name";
const SETTLE_MS = 1500;
const RENEW_MS = 10 * 60000;
const TIMESTAMP_SLACK_MS = 2000;

export interface ProfileActivity {
    application_id: string;
    name: string;
    type: number;
    platform: string;
    status_display_type: number;
    details: string;
    state?: string;
    assets?: { large_image: string; large_text: string; };
    timestamps?: { start: number; end?: number; };
    buttons: { label: string; url: string; }[];
}

interface Reply {
    status: number;
    text: string;
    body: Record<string, unknown>;
}

interface Callbacks {
    onChange(): void;
    onSignedOut(): void;
}

const buttonForms: ((buttons: ProfileActivity["buttons"]) => object)[] = [
    buttons => ({ buttons }),
    buttons => ({ buttons: buttons.map(button => button.label), metadata: { button_urls: buttons.map(button => button.url) } }),
    () => ({})
];

function atLeastTwo(text: string | undefined): string | undefined {
    return text?.padEnd(2, "\u200b");
}

function changed(previous: ProfileActivity, next: ProfileActivity): boolean {
    const { timestamps: before, ...restBefore } = previous;
    const { timestamps: later, ...restAfter } = next;
    if (JSON.stringify(restBefore) !== JSON.stringify(restAfter)) return true;
    if (!before || !later) return before !== later;
    if (Math.abs(before.start - later.start) > TIMESTAMP_SLACK_MS) return true;
    if (before.end === undefined || later.end === undefined) return before.end !== later.end;
    return Math.abs(before.end - later.end) > TIMESTAMP_SLACK_MS;
}

async function call(path: string, token: string, payload?: object): Promise<Reply> {
    const response = await phoenix.fetch(API + path, {
        method: payload ? "POST" : "GET",
        headers: { "Authorization": `Bearer ${token}`, "User-Agent": USER_AGENT, "Content-Type": "application/json" },
        body: payload && JSON.stringify(payload),
        redirectHosts: []
    });
    const text = response.text();
    let body: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch { }
    return { status: response.status, text, body };
}

export class DiscordProfile {
    problem: string | undefined;
    private account: DeviceLink;
    private wanted: ProfileActivity | undefined;
    private sent: ProfileActivity | undefined;
    private sentAt = 0;
    private busy = false;
    private stopped = false;
    private form = 0;
    private failures = 0;
    private pausedUntil = 0;
    private rejectedToken: string | undefined;

    constructor(applicationId: string, private callbacks: Callbacks) {
        this.account = new DeviceLink({
            service: "Discord",
            clientId: applicationId,
            scope: "openid sdk.social_layer_presence",
            storageKey: "discord",
            codeUrl: `${API}/oauth2/device/authorize`,
            tokenUrl: `${API}/oauth2/token`,
            unsupported: "Maple's Discord app doesn't allow signing in yet."
        });
    }

    get signedIn(): boolean {
        return this.account.linked;
    }

    get name(): string | undefined {
        return phoenix.storage.get<string>(NAME_KEY);
    }

    async signIn(cancelled: () => boolean, onCode: (code: LinkCode) => void): Promise<void> {
        await this.account.link(cancelled, onCode);
        if (!this.signedIn) return;
        this.rejectedToken = undefined;
        this.setProblem(undefined);
        try {
            const { username } = (await call("/users/@me", await this.account.accessToken())).body;
            if (typeof username === "string") phoenix.storage.set(NAME_KEY, username);
        } catch {
            phoenix.storage.delete(NAME_KEY);
        }
        this.show(this.wanted);
    }

    async signOut(): Promise<void> {
        await this.end();
        await this.account.forget();
        phoenix.storage.delete(NAME_KEY);
        this.setProblem(undefined);
    }

    show(activity: ProfileActivity | undefined): void {
        this.wanted = activity && { ...activity, details: atLeastTwo(activity.details)!, state: atLeastTwo(activity.state) };
        if (!this.busy && !this.stopped && this.signedIn && this.due()) void this.run();
    }

    stop(): void {
        this.stopped = true;
        this.wanted = undefined;
        if (this.signedIn) void this.end();
    }

    private get session(): string | undefined {
        return phoenix.storage.get<string>(SESSION_KEY);
    }

    private due(): boolean {
        if (!this.wanted) return this.session !== undefined;
        return !this.sent || changed(this.sent, this.wanted) || Date.now() - this.sentAt > RENEW_MS;
    }

    private async run(): Promise<void> {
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
                        this.sent = undefined;
                        this.callbacks.onSignedOut();
                        return;
                    }
                    phoenix.log.warn("Updating the Discord profile failed:", error instanceof Error ? error.message : String(error));
                    this.pausedUntil = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(this.failures++, 4));
                    this.setProblem("Discord couldn't be reached. Retrying…");
                }
            }
        } finally {
            this.busy = false;
        }
    }

    private async push(activity: ProfileActivity): Promise<void> {
        const token = await this.account.accessToken(this.rejectedToken);
        const { session } = this;
        const { buttons, timestamps, ...rest } = activity;
        const reply = await call("/users/@me/headless-sessions", token, {
            activities: [{
                ...rest,
                timestamps: timestamps && { start: String(timestamps.start), end: timestamps.end === undefined ? undefined : String(timestamps.end) },
                ...(buttons.length > 0 ? buttonForms[this.form](buttons) : {})
            }],
            token: session
        });
        if (reply.status === 200 && typeof reply.body.token === "string") {
            phoenix.storage.set(SESSION_KEY, reply.body.token);
            this.rejectedToken = undefined;
            this.failures = 0;
            this.settle(activity, undefined);
            if (this.stopped || !this.signedIn) await this.end(token);
        } else if (reply.status === 401) {
            if (this.rejectedToken !== undefined && this.rejectedToken !== token) throw new LinkRequiredError();
            this.rejectedToken = token;
        } else if (reply.status === 429) {
            this.pausedUntil = Date.now() + Math.max(1, Number(reply.body.retry_after) || 5) * 1000;
        } else if (reply.status === 202) {
            this.pausedUntil = Date.now() + 5000;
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

    private settle(activity: ProfileActivity, problem: string | undefined): void {
        this.sent = activity;
        this.sentAt = Date.now();
        this.setProblem(problem);
    }

    private async end(token?: string): Promise<void> {
        const { session } = this;
        phoenix.storage.delete(SESSION_KEY);
        this.sent = undefined;
        if (!session) return;
        try {
            const { status } = await call("/users/@me/headless-sessions/delete", token ?? await this.account.accessToken(), { token: session });
            if (status >= 400 && status !== 404) phoenix.log.warn(`Clearing the Discord profile failed (HTTP ${status}).`);
        } catch (error) {
            phoenix.log.warn("Clearing the Discord profile failed:", error instanceof Error ? error.message : String(error));
        }
    }

    private setProblem(problem: string | undefined): void {
        if (this.problem === problem) return;
        this.problem = problem;
        this.callbacks.onChange();
    }
}
