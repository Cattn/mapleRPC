/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";

import { delay, LinkRequiredError, MapleRequestError, request } from "./transport";

const CLIENT_ID = "maple-rpc";
const SCOPE = "offline_access listening:read";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const EXPIRY_MARGIN_MS = 60000;

interface Tokens {
    access: string;
    refresh: string;
    expiresAt: number;
}

export interface LinkCode {
    code: string;
    url: string;
}

let tokenStore: DataStore.UseStore | undefined;
let queue: Promise<unknown> = Promise.resolve();

function store(): DataStore.UseStore {
    return tokenStore ??= DataStore.createStore("MapleRPC", "tokens");
}

function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => { });
    return result;
}

function post(serverUrl: string, path: string, body: Record<string, string>, signal = new AbortController().signal): Promise<string> {
    return request(`${serverUrl}/api/auth${path}`, {
        method: "POST",
        body: new URLSearchParams({ client_id: CLIENT_ID, ...body })
    }, signal);
}

function revoke(serverUrl: string, tokens: Tokens): Promise<boolean> {
    return post(serverUrl, "/oauth2/revoke", { token_type_hint: "refresh_token", token: tokens.refresh }).then(() => true, () => false);
}

function parseTokens(body: string): Tokens {
    const { access_token, refresh_token, expires_in } = JSON.parse(body) ?? {};
    if (typeof access_token !== "string" || typeof refresh_token !== "string" || !Number.isFinite(expires_in)) {
        throw new Error("Invalid Maple token response.");
    }
    return { access: access_token, refresh: refresh_token, expiresAt: Date.now() + expires_in * 1000 };
}

function parseCode(body: string) {
    const { device_code, user_code, verification_uri_complete, expires_in, interval } = JSON.parse(body) ?? {};
    if (typeof device_code !== "string" || typeof user_code !== "string" || !/^[A-Z0-9]{8}$/.test(user_code)
        || typeof verification_uri_complete !== "string" || new URL(verification_uri_complete).protocol !== "https:"
        || !Number.isFinite(expires_in)) {
        throw new Error("Invalid Maple link response.");
    }
    return {
        device: device_code,
        shown: { code: `${user_code.slice(0, 4)}-${user_code.slice(4)}`, url: verification_uri_complete },
        expiresAt: Date.now() + expires_in * 1000,
        waitMs: Math.max(1, Number.isFinite(interval) ? interval : 5) * 1000
    };
}

function codeError(error: unknown): Error {
    if (error instanceof MapleRequestError) {
        if (error.code === "invalid_client" || error.status === 404) return new Error("This Maple server doesn't support linking MapleRPC yet.");
        if (error.status === 429) return new Error("Too many link attempts. Wait a minute, then try again.");
    }
    return new Error("Maple couldn't be reached to link your account. Try again.");
}

export async function isLinked(serverUrl: string): Promise<boolean> {
    return await DataStore.get<Tokens>(serverUrl, store()) !== undefined;
}

export async function linkAccount(serverUrl: string, signal: AbortSignal, onCode: (code: LinkCode) => void): Promise<void> {
    const link = await post(serverUrl, "/device/code", { scope: SCOPE }, signal).then(parseCode).catch(error => { throw codeError(error); });
    signal.throwIfAborted();
    onCode(link.shown);
    let { waitMs } = link;
    while (Date.now() < link.expiresAt) {
        await delay(waitMs, signal);
        signal.throwIfAborted();
        try {
            const tokens = parseTokens(await post(serverUrl, "/oauth2/token", { grant_type: DEVICE_GRANT, device_code: link.device }, signal));
            await exclusive(async () => {
                const previous = await DataStore.get<Tokens>(serverUrl, store());
                await DataStore.set(serverUrl, tokens, store());
                if (previous) await revoke(serverUrl, previous);
            });
            return;
        } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof MapleRequestError) || error.status >= 500 || error.code === "authorization_pending") continue;
            if (error.code === "slow_down" || error.status === 429) waitMs += 5000;
            else if (error.code === "access_denied") throw new Error("You chose Deny in Maple, so MapleRPC wasn't linked.");
            else if (error.code === "expired_token") break;
            else throw new Error("Maple couldn't finish linking. Try again.");
        }
    }
    throw new Error("The link code expired. Try again.");
}

export function accessToken(serverUrl: string, rejected?: string): Promise<string> {
    return exclusive(async () => {
        const tokens = await DataStore.get<Tokens>(serverUrl, store());
        if (!tokens) throw new LinkRequiredError();
        if (tokens.access !== rejected && tokens.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return tokens.access;
        try {
            const renewed = parseTokens(await post(serverUrl, "/oauth2/token", { grant_type: "refresh_token", refresh_token: tokens.refresh }));
            await DataStore.set(serverUrl, renewed, store());
            return renewed.access;
        } catch (error) {
            if (!(error instanceof MapleRequestError) || error.code !== "invalid_grant") throw error;
            await DataStore.del(serverUrl, store());
            throw new LinkRequiredError();
        }
    });
}

export function unlinkAccount(serverUrl: string): Promise<boolean> {
    return exclusive(async () => {
        const tokens = await DataStore.get<Tokens>(serverUrl, store());
        if (!tokens) return true;
        await DataStore.del(serverUrl, store());
        return revoke(serverUrl, tokens);
    });
}
