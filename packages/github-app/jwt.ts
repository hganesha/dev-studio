import { createPrivateKey, sign } from "node:crypto";

const base64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

/**
 * The short-lived App JWT (RS256) that authenticates Studio as the GitHub App itself. GitHub accepts at most ten minutes;
 * `iat` is backdated a minute to allow for clock drift, as GitHub recommends. Only ever sent to the connection's own API host,
 * to list installations and to mint installation tokens.
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 */
export function appJwt(appId: number, privateKeyPem: string, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }));
  let key;
  try { key = createPrivateKey({ key: privateKeyPem, format: "pem" }); }
  catch { throw new Error("the GitHub App private key cannot be read; replace it in Settings → Connections"); }
  if (key.asymmetricKeyType !== "rsa") throw new Error("a GitHub App private key is an RSA key");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${base64url(signature)}`;
}
