// tokenId is a local imported account entry. roleId comes from the game server.
export function normalizeRoleId(roleId) {
  if (typeof roleId !== "string" && typeof roleId !== "number") return null;
  if (
    typeof roleId === "number" &&
    (!Number.isSafeInteger(roleId) || roleId <= 0)
  )
    return null;
  const id = String(roleId).trim();
  return id && id !== "0" ? id : null;
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const decodeBase64Text = (value) => {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return null;
  const unpadded = compact
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/=+$/, "");
  if (!unpadded || unpadded.length % 4 === 1) return null;
  if (!/^[A-Z0-9+/]+$/i.test(unpadded)) return null;
  const padLen = (4 - (unpadded.length % 4)) % 4;
  const padded = unpadded + "=".repeat(padLen);

  let bytes;
  if (typeof atob === "function") {
    try {
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } catch {
      return null;
    }
  } else {
    const out = [];
    for (let i = 0; i < padded.length; i += 4) {
      const c0 = BASE64_ALPHABET.indexOf(padded[i]);
      const c1 = BASE64_ALPHABET.indexOf(padded[i + 1]);
      const c2 =
        padded[i + 2] === "=" ? -1 : BASE64_ALPHABET.indexOf(padded[i + 2]);
      const c3 =
        padded[i + 3] === "=" ? -1 : BASE64_ALPHABET.indexOf(padded[i + 3]);
      if (c0 < 0 || c1 < 0) return null;
      out.push((c0 << 2) | (c1 >> 4));
      if (c2 >= 0) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 >= 0) out.push(((c2 & 0x03) << 6) | c3);
    }
    bytes = new Uint8Array(out);
  }

  if (typeof TextDecoder === "function") {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      // Fall through to Latin-1 decoding.
    }
  }
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) {
    text += String.fromCharCode(bytes[i]);
  }
  return text;
};

/** @returns {string | null} The role ID supplied by a session, when available. */
export const extractRoleIdFromSessionToken = (sessionToken, depth = 0) => {
  if (depth > 2 || typeof sessionToken !== "string") return null;
  const trimmed = sessionToken.trim();
  if (!trimmed) return null;

  const extractFromParsed = (parsed) => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const direct = normalizeRoleId(parsed.roleId ?? parsed.role?.roleId);
    if (direct) return direct;
    for (const nestedKey of ["token", "roleToken", "gameToken"]) {
      const nested = parsed[nestedKey];
      if (typeof nested === "string" && nested.trim() && nested !== trimmed) {
        const nestedRoleId = extractRoleIdFromSessionToken(nested, depth + 1);
        if (nestedRoleId) return nestedRoleId;
      }
    }
    return null;
  };

  try {
    const parsed = JSON.parse(trimmed);
    const fromJson = extractFromParsed(parsed);
    if (fromJson) return fromJson;
  } catch {
    // Fall through to JWT / Base64 JSON decoding.
  }

  const jwtParts = trimmed.split(".");
  if (jwtParts.length === 3 && jwtParts[1]) {
    const decodedPayload = decodeBase64Text(jwtParts[1]);
    if (decodedPayload) {
      try {
        const fromJwt = extractFromParsed(JSON.parse(decodedPayload));
        if (fromJwt) return fromJwt;
      } catch {
        // Ignore non-JSON JWT payload.
      }
    }
  }

  const cleanBase64 = trimmed.replace(/^data:.*base64,/, "").trim();
  if (cleanBase64) {
    const decoded = decodeBase64Text(cleanBase64);
    if (decoded && decoded !== trimmed) {
      try {
        const fromBase64 = extractFromParsed(JSON.parse(decoded));
        if (fromBase64) return fromBase64;
      } catch {
        // Ignore non-JSON Base64 text.
      }
    }
  }

  return null;
};
