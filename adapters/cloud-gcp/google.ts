const metadata = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/";

async function fromMetadata(path: string) {
  const response = await fetch(metadata + path, {
    headers: { "Metadata-Flavor": "Google" }, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || response.headers.get("metadata-flavor") !== "Google") throw Error("GCE metadata unavailable");
  return response;
}

export function audience(origin: string, nonce: string) {
  return origin + "/api/runners/enroll?nonce=" + encodeURIComponent(nonce);
}

export async function googleInstanceProof(origin: string, nonce: string) {
  const query = new URLSearchParams({ audience: audience(origin, nonce), format: "full" });
  return (await fromMetadata("identity?" + query)).text();
}

export type GoogleRequest = <T>(url: string, body?: object) => Promise<T>;

/** Controller service account only. Cloud Build executes with its own explicitly named identity. */
export function googleRequest(): GoogleRequest {
  let token: string;
  let refreshAt = 0;
  return async (url, body) => {
    if (Date.now() >= refreshAt) {
      const grant = await (await fromMetadata("token")).json();
      if (!grant.access_token || !Number.isFinite(grant.expires_in)) throw Error("Missing GCE access token");
      token = grant.access_token;
      refreshAt = Date.now() + (grant.expires_in - 60) * 1000;
    }
    const response = await fetch(url, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw Error("Google Cloud request failed with HTTP " + response.status);
    return response.json();
  };
}

export const projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const accountEmail = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;
