import { internalError, invalidParams } from "./errors.js";
import { isRecord } from "./objects.js";

export const MAX_CURSOR_BYTES = 1024;
export const MAX_SEEN_IDS = 50;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type CursorKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.deriveKey>>;

export type CursorState = { v: 1; t: number; id: string; f: number; s: string[]; i: number };

export async function deriveCursorKey(s2sSubkey: string): Promise<CursorKey> {
  if (!s2sSubkey) throw new Error("Missing S2S subkey");
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", encoder.encode(s2sSubkey), "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("mcp-events-connector-cursor-v1") },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(value: string) {
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  if (base64url(bytes) !== value) throw invalidParams("invalid cursor");
  return bytes;
}

function macInput(scope: string, eventName: string, payload: string) {
  return encoder.encode(`c1.${scope}.${eventName}.${payload}`);
}

export async function encodeCursor(key: CursorKey, scope: string, eventName: string, state: CursorState): Promise<string> {
  const seen = state.s.slice(-MAX_SEEN_IDS);
  for (;;) {
    const payload = base64url(encoder.encode(JSON.stringify({ ...state, s: seen })));
    // Four separator/prefix characters and 43 unpadded base64url HMAC characters.
    if (payload.length + 47 <= MAX_CURSOR_BYTES) {
      const mac = await globalThis.crypto.subtle.sign("HMAC", key, macInput(scope, eventName, payload));
      return `c1.${payload}.${base64url(new Uint8Array(mac))}`;
    }
    if (seen.length === 0) throw internalError();
    seen.shift();
  }
}

function isCursorState(value: unknown): value is CursorState {
  return isRecord(value) && Object.keys(value).length === 6 && value.v === 1 &&
    Number.isFinite(value.t) && typeof value.id === "string" &&
    Number.isFinite(value.f) && Number.isFinite(value.i) &&
    Array.isArray(value.s) && value.s.length <= MAX_SEEN_IDS &&
    value.s.every(id => typeof id === "string");
}

export async function decodeCursor(key: CursorKey, scope: string, eventName: string, cursor: unknown): Promise<CursorState> {
  try {
    if (typeof cursor === "string" && cursor.length <= MAX_CURSOR_BYTES) {
      const parts = /^c1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(cursor);
      if (parts) {
        const [, payload, mac] = parts;
        const valid = await globalThis.crypto.subtle.verify(
          "HMAC", key, unbase64url(mac), macInput(scope, eventName, payload),
        );
        if (valid) {
          const state: unknown = JSON.parse(decoder.decode(unbase64url(payload)));
          if (isCursorState(state)) return state;
        }
      }
    }
  } catch {
    throw invalidParams("invalid cursor");
  }
  throw invalidParams("invalid cursor");
}
