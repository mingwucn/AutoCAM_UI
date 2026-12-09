import React, { useEffect, useId, useState } from "react";
import { Module3ReplayPanel } from "./module3_replay_panel.jsx";
import { createReplayClient } from "./module3_replay_client.mjs";

export const DEFAULT_REPLAY_BASE_URL = "http://127.0.0.1:8765";

function isLoopbackHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "::1") return true;
  const octets = host.split(".");
  if (octets.length !== 4 || !/^127$/.test(octets[0])) return false;
  return octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export function normalizeReplayBaseURL(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new Error("Enter a valid HTTP or HTTPS loopback replay endpoint.");
  }

  const rawAuthority = String(value ?? "").trim().match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1] ?? "";
  const hasCredentials = url.username !== "" || url.password !== "" || rawAuthority.includes("@");
  if (!/^https?:$/.test(url.protocol) || !isLoopbackHostname(url.hostname) || hasCredentials ||
      (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("Replay endpoint must use HTTP or HTTPS on loopback, without credentials, path, query, or fragment.");
  }
  url.pathname = "/";
  return url;
}

export function resolveReplayConnectionPolicy(pageLocation, tokenValue) {
  const pageIsLoopback = isLoopbackHostname(pageLocation?.hostname);
  const token = String(tokenValue ?? "").trim();
  const requiresToken = pageLocation?.protocol === "https:" && !pageIsLoopback;
  if (requiresToken && !token) {
    throw new Error("A session token is required when connecting from an HTTPS page.");
  }
  return { pageIsLoopback, requiresToken, token };
}

export function createLoopbackFetch(baseURL, pageIsLoopback, session, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("This browser does not provide fetch.");

  return async (input, init = {}) => {
    let requestURL;
    try {
      requestURL = new URL(typeof input === "string" ? input : input?.url, baseURL);
    } catch {
      throw new Error("Replay request did not target a valid local endpoint.");
    }
    if (requestURL.origin !== baseURL.origin || !isLoopbackHostname(requestURL.hostname)) {
      throw new Error("Replay requests are restricted to the configured loopback endpoint.");
    }

    const headers = new Headers(init.headers || {});
    if (session.token) headers.set("Authorization", `Bearer ${session.token}`);
    else headers.delete("Authorization");
    const options = { ...init, headers, credentials: "omit", redirect: "error" };
    if (!pageIsLoopback) options.targetAddressSpace = "loopback";
    else delete options.targetAddressSpace;

    const response = await fetchImpl(requestURL.href, options);
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      throw new Error("Replay service redirects are blocked; connect directly to its loopback endpoint.");
    }
    if (response.url) {
      let finalURL;
      try {
        finalURL = new URL(response.url);
      } catch {
        throw new Error("Replay service returned an invalid response URL.");
      }
      if (finalURL.origin !== baseURL.origin || !isLoopbackHostname(finalURL.hostname)) {
        throw new Error("Replay response left the configured loopback endpoint.");
      }
    }
    return response;
  };
}

export function Module3ReplayConnection({
  initialBaseURL = DEFAULT_REPLAY_BASE_URL,
  createView,
  decodeSTL,
}) {
  const endpointId = useId();
  const tokenId = useId();
  const [baseURL, setBaseURL] = useState(() => String(initialBaseURL || DEFAULT_REPLAY_BASE_URL));
  const [token, setToken] = useState("");
  const [connection, setConnection] = useState(null);
  const [error, setError] = useState("");
  const viewerReady = typeof createView === "function" && typeof decodeSTL === "function";

  useEffect(() => () => {
    if (connection) connection.session.token = "";
  }, [connection]);

  function disconnect(event) {
    // The same button can become a submit button before activation finishes.
    event.preventDefault();
    if (connection) connection.session.token = "";
    setConnection(null);
    setToken("");
    setError("");
  }

  function connect(event) {
    event.preventDefault();
    setError("");
    if (!viewerReady) {
      setError("The replay viewer is waiting for its rendering factories.");
      return;
    }

    try {
      const endpoint = normalizeReplayBaseURL(baseURL);
      const pageLocation = typeof window === "undefined" ? null : window.location;
      const policy = resolveReplayConnectionPolicy(pageLocation, token);
      const session = { token: policy.token };
      const client = createReplayClient({
        baseURL: endpoint.href,
        fetchImpl: createLoopbackFetch(endpoint, policy.pageIsLoopback, session),
      });
      setConnection({ client, session });
      setToken("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not connect to the local replay service.");
    }
  }

  return (
    <section className="module3-replay-connection" aria-label="Local replay connection">
      <form onSubmit={connect}>
        <label htmlFor={endpointId}>Companion URL</label>
        <input
          id={endpointId}
          name="companion-url"
          type="url"
          autoComplete="url"
          value={baseURL}
          disabled={Boolean(connection)}
          onChange={event => setBaseURL(event.target.value)}
        />
        <label htmlFor={tokenId}>Session token</label>
        <input
          id={tokenId}
          name="session-token"
          type="password"
          autoComplete="off"
          value={token}
          disabled={Boolean(connection)}
          onChange={event => setToken(event.target.value)}
        />
        {connection ? (
          <button type="button" onClick={disconnect}>Disconnect</button>
        ) : (
          <button type="submit" disabled={!viewerReady}>Connect</button>
        )}
        {!viewerReady && <p role="status">The host has not supplied the replay viewer rendering factories.</p>}
        {error && <p role="alert">{error}</p>}
      </form>
      {connection && (
        <Module3ReplayPanel
          client={connection.client}
          createView={createView}
          decodeSTL={decodeSTL}
        />
      )}
    </section>
  );
}

export default Module3ReplayConnection;
