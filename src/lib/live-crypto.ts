function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Derives an AES-256-GCM CryptoKey scoped to a Live room and its ephemeral secret.
 */
export async function deriveRoomKey(
  room: string,
  roomSecret: string
): Promise<CryptoKey> {
  const material = new TextEncoder().encode(`clipbox-live:${room}:${roomSecret}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptRelayPayload(
  key: CryptoKey,
  plaintextObj: unknown
): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(plaintextObj));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoded
  );
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptRelayPayload<T>(
  key: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string
): Promise<T | null> {
  try {
    const ivBytes = base64ToBytes(ivBase64);
    const cipherBytes = base64ToBytes(ciphertextBase64);
    const ivCopy = new Uint8Array(ivBytes.byteLength);
    ivCopy.set(ivBytes);
    const cipherCopy = new Uint8Array(cipherBytes.byteLength);
    cipherCopy.set(cipherBytes);

    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ivCopy },
      key,
      cipherCopy
    );
    const json = new TextDecoder().decode(decrypted);
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}
