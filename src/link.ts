import { DeviceLink, LinkCode, postForm, Tokens } from "./oauth";

const CLIENT_ID = "maple-rpc";
const links = new Map<string, DeviceLink>();

function mapleLink(serverUrl: string): DeviceLink {
    let link = links.get(serverUrl);
    if (!link) {
        link = new DeviceLink({
            service: "Maple",
            clientId: CLIENT_ID,
            scope: "offline_access listening:read",
            storageKey: `link:${serverUrl}`,
            codeUrl: `${serverUrl}/api/auth/device/code`,
            tokenUrl: `${serverUrl}/api/auth/oauth2/token`,
            unsupported: "This Maple server doesn't support linking MapleRPC yet."
        });
        links.set(serverUrl, link);
    }
    return link;
}

async function revoke(serverUrl: string, tokens: Tokens | undefined): Promise<boolean> {
    if (!tokens) return true;
    return postForm(`${serverUrl}/api/auth/oauth2/revoke`, { client_id: CLIENT_ID, token_type_hint: "refresh_token", token: tokens.refresh })
        .then(() => true, () => false);
}

export function isLinked(serverUrl: string): boolean {
    return mapleLink(serverUrl).linked;
}

export async function linkAccount(serverUrl: string, cancelled: () => boolean, onCode: (code: LinkCode) => void): Promise<void> {
    await revoke(serverUrl, await mapleLink(serverUrl).link(cancelled, onCode));
}

export function accessToken(serverUrl: string, rejected?: string): Promise<string> {
    return mapleLink(serverUrl).accessToken(rejected);
}

export async function unlinkAccount(serverUrl: string): Promise<boolean> {
    return revoke(serverUrl, await mapleLink(serverUrl).forget());
}
