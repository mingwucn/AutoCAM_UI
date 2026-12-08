const TERMINAL = new Set(["completed", "stopped", "blocked", "failed"]);
const MAX_STATUS_CONFLICTS = 5;

function requestError(response, payload) {
  const error = new Error(payload?.error || `Replay request failed with HTTP ${response.status}`);
  error.status = response.status;
  return error;
}

function makeURL(baseURL, path) {
  return new URL(path, baseURL).href;
}

function delay(milliseconds, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException("The operation was aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal.reason || new DOMException("The operation was aborted", "AbortError"));
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256(bytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("SHA-256 verification requires Web Crypto");
  }
  return bytesToHex(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

function metadata(id, records) {
  if (!id) return null;
  return { id, ...(records?.[id] || {}) };
}

export function createReplayClient({ baseURL, token = "", fetchImpl = globalThis.fetch, delayMs = 250 }) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
  const base = new URL(baseURL);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const runIdentities = new Map();

  async function json(path, { method = "GET", body, signal } = {}) {
    const requestHeaders = { ...headers };
    if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
    const response = await fetchImpl(makeURL(base, path), {
      method,
      headers: requestHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) throw requestError(response, payload);
    return payload;
  }

  function verifyStatus(snapshot, runId) {
    if (snapshot?.run_id !== runId) throw new Error("Replay status receipt has a different run ID");
    const expected = runIdentities.get(runId);
    if (expected && (snapshot.case_id !== expected.case_id || snapshot.revision !== expected.revision)) {
      throw new Error("Replay status receipt has a different case or revision");
    }
    return snapshot;
  }

  async function status(runId, signal) {
    return verifyStatus(await json(`/v1/runs/${encodeURIComponent(runId)}`, { signal }), runId);
  }

  return {
    async cases(signal) {
      const payload = await json("/v1/cases", { signal });
      if (!Array.isArray(payload?.cases)) throw new Error("Replay service returned no case list");
      return payload.cases;
    },

    async start(selection, signal) {
      const expected = { case_id: selection?.case_id, revision: selection?.revision };
      const receipt = await json("/v1/runs", {
        method: "POST",
        body: expected,
        signal,
      });
      if (!receipt?.run_id) throw new Error("Replay start receipt has no run ID");
      if (receipt.case_id !== expected.case_id || receipt.revision !== expected.revision) {
        throw new Error("Replay start receipt has a different case or revision");
      }
      runIdentities.set(receipt.run_id, expected);
      return receipt;
    },

    status,

    async asset(runId, assetId, descriptors, signal) {
      const descriptor = descriptors?.[assetId];
      if (!descriptor) throw new Error(`No display descriptor for asset ${assetId}`);
      const indexed = descriptor.indexed_mesh;
      const selected = indexed || descriptor;
      const expected = selected.sha256;
      if (!/^[0-9a-f]{64}$/.test(expected || "")) throw new Error(`Invalid SHA-256 for asset ${assetId}`);
      const suffix = indexed ? "/indexed" : "";
      const path = `/v1/runs/${encodeURIComponent(runId)}/assets/${encodeURIComponent(assetId)}${suffix}`;
      const response = await fetchImpl(makeURL(base, path), { method: "GET", headers: { ...headers }, signal });
      if (!response.ok) {
        let payload;
        try { payload = await response.json(); } catch { payload = null; }
        throw requestError(response, payload);
      }
      const bytes = await response.arrayBuffer();
      const actual = await sha256(bytes);
      if (actual !== expected) throw new Error(`SHA-256 mismatch for asset ${assetId}`);
      return { format: indexed ? "ply" : "stl", bytes, sha256: actual };
    },

    async watch(runId, { signal, onStatus } = {}) {
      let conflicts = 0;
      while (true) {
        let snapshot;
        try {
          snapshot = await status(runId, signal);
          conflicts = 0;
        } catch (error) {
          if (error.status !== 409 || ++conflicts > MAX_STATUS_CONFLICTS) throw error;
          await delay(delayMs, signal);
          continue;
        }
        onStatus?.(snapshot);
        if (TERMINAL.has(snapshot?.status)) return snapshot;
        await delay(delayMs, signal);
      }
    },
  };
}

export function resolveReplayFrame(snapshot, sourceOrder, { phase } = {}) {
  const manifest = snapshot?.manifest;
  const viewer = snapshot?.viewer || {};
  const row = manifest?.sequence?.find(item => String(item.source_order) === String(sourceOrder));
  if (!row) throw new RangeError(`No replay sequence row at source order ${sourceOrder}`);

  const transition = row.setup_transition;
  const setupOnly = phase === "setup" || row.execution_status === "setup";
  const setupId = transition?.to_setup_id ?? row.setup_id ?? viewer.initial?.setup_id ?? null;
  const setupRecord = viewer.setups?.[setupId];
  const fixtures = setupRecord?.fixture_asset_ids || [];
  const holding = fixtures.length > 1 ? [...fixtures] : (fixtures[0] ?? null);
  const remaining = setupOnly
    ? (transition?.carried_stock_asset_id ?? row.before_asset_id ?? row.after_asset_id
      ?? manifest.last_valid_stock_asset_id ?? viewer.initial?.stock_asset_id ?? null)
    : (row.after_asset_id ?? row.before_asset_id ?? manifest.last_valid_stock_asset_id
      ?? viewer.initial?.stock_asset_id ?? null);
  const executedCut = row.execution_status === "executed" && !setupOnly;
  const action = metadata(row.action_id, viewer.actions);
  const step = viewer.steps?.[row.source_step_id];
  const operation = action
    ? { ...action, source_step_id: row.source_step_id, ...(action.label || !step?.label ? {} : { label: step.label }) }
    : (row.source_step_id ? { id: row.source_step_id, ...(step || {}), source_step_id: row.source_step_id } : null);

  return {
    row,
    assets: {
      remaining,
      target: manifest.target_asset_id ?? viewer.initial?.target_asset_id ?? null,
      holding,
      removed: executedCut ? (row.removed_asset_id ?? null) : null,
      offcut: executedCut ? (row.offcut_asset_id ?? null) : null,
    },
    info: viewer.initial || {},
    operation,
    features: setupOnly ? [] : (row.feature_ids || []).map(id => metadata(id, viewer.features)),
    setup: metadata(setupId, viewer.setups),
    tool: setupOnly ? null : metadata(row.tool_id, viewer.tools),
  };
}
