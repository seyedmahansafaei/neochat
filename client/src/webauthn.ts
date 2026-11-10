import { post } from "./api";
import type { User } from "./types";

// Passkeys: the browser and the phone's lock do the work; the server keeps public keys only.

const toB64 = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromB64 = (s: string) => {
  const p = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(p + "===".slice((p.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

export const passkeysSupported = () =>
  typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials;

interface RegOptions {
  challenge: string;
  rp: { name: string; id: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout: number;
  attestation: AttestationConveyancePreference;
  authenticatorSelection: AuthenticatorSelectionCriteria;
  excludeCredentials: { type: "public-key"; id: string }[];
}

/** Adds a passkey for my account on this device (Face ID, fingerprint, the phone's lock). */
export async function addPasskey(name?: string) {
  const o = await post<RegOptions>("/api/me/passkeys/begin");
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64(o.challenge),
      user: { ...o.user, id: fromB64(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((c) => ({ type: c.type, id: fromB64(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("cancelled");
  const r = cred.response as AuthenticatorAttestationResponse;
  return post<{ id: string; name: string }>("/api/me/passkeys", {
    id: cred.id,
    clientDataJSON: toB64(r.clientDataJSON),
    attestationObject: toB64(r.attestationObject),
    name,
  });
}

/** Signs in with a passkey kept on this device or a nearby phone; no username needed. */
export async function signInWithPasskey() {
  const o = await post<{
    challenge: string;
    rpId: string;
    timeout: number;
    userVerification: UserVerificationRequirement;
  }>("/api/auth/passkey/begin");
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64(o.challenge),
      rpId: o.rpId,
      timeout: o.timeout,
      userVerification: o.userVerification,
      allowCredentials: [],
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("cancelled");
  const r = cred.response as AuthenticatorAssertionResponse;
  return post<{ token: string; user: User }>("/api/auth/passkey/finish", {
    id: cred.id,
    clientDataJSON: toB64(r.clientDataJSON),
    authenticatorData: toB64(r.authenticatorData),
    signature: toB64(r.signature),
    userHandle: r.userHandle ? toB64(r.userHandle) : "",
  });
}

/** A passkey prompt the person closed is not an error worth showing. */
export const cancelled = (e: unknown) =>
  (e as Error)?.name === "NotAllowedError" ||
  (e as Error)?.name === "AbortError" ||
  (e as Error)?.message === "cancelled";
