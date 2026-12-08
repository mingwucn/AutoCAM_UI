"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const { createRequire } = require("node:module");
const path = require("node:path");

const CASE = { case_id: "synthetic-box", revision: "a".repeat(64), label: "Synthetic box" };
const BLOCKED_CASE = { case_id: "synthetic-blocked", revision: "b".repeat(64), label: "Synthetic blocked workplan" };
const CYL_CASE = { case_id: "synthetic-cylinder", revision: "c".repeat(64), label: "Synthetic cylinder" };
const HASH_CASE = { case_id: "synthetic-hash-error", revision: "d".repeat(64), label: "Synthetic hash error" };
const FAILURE_REASON = "Synthetic strategy is unsupported";
const SECURE_PREVIEW_HOST = "module3-replay.test";
const sha256 = data => createHash("sha256").update(data).digest("hex");

function syntheticSTL() {
  const vertices = [[0, 0, 0], [12, 0, 0], [0, 12, 0], [0, 0, 12]];
  const faces = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]];
  const mesh = Buffer.alloc(84 + 50 * faces.length);
  mesh.writeUInt32LE(faces.length, 80);
  for (const [number, face] of faces.entries()) {
    for (const [corner, vertex] of face.entries()) {
      for (const [axis, coordinate] of vertices[vertex].entries()) {
        mesh.writeFloatLE(coordinate, 96 + number * 50 + corner * 12 + axis * 4);
      }
    }
  }
  return mesh;
}

function syntheticPLY() {
  const header = Buffer.from("ply\nformat binary_little_endian 1.0\nelement vertex 4\nproperty double x\nproperty double y\nproperty double z\nelement face 4\nproperty list uchar uint vertex_indices\nend_header\n");
  const body = Buffer.alloc(4 * 24 + 4 * 13);
  [0,0,0,12.00000000001,0,0,0,12,0,0,0,12].forEach((v,i)=>body.writeDoubleLE(v,i*8));
  [[0,2,1],[0,1,3],[1,2,3],[0,3,2]].forEach((face,i)=>{const offset=96+i*13;body[offset]=3;face.forEach((v,j)=>body.writeUInt32LE(v,offset+1+j*4));});
  return Buffer.concat([header,body]);
}

async function startServer(handler, tls) {
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = tls ? `https://${SECURE_PREVIEW_HOST}` : "http://127.0.0.1";
  return { origin: `${address}:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)) };
}

async function createBuiltRoute(build) {
  const root = await fs.realpath(build);
  const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
    ".json": "application/json", ".css": "text/css", ".png": "image/png",
    ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".wasm": "application/wasm" };
  const builtAssets = Object.fromEntries(await Promise.all(["app.js", "view.js"].map(async name => [
    name, sha256(await fs.readFile(path.join(root, "rrv2_module3", "assets", name))),
  ])));
  async function handle(request, response) {
    try {
      const name = new URL(request.url, "http://127.0.0.1").pathname;
      const relative = name.endsWith("/") ? name + "index.html" : name;
      const file = path.resolve(root, "." + relative);
      if (request.method !== "GET" || !file.startsWith(root + path.sep)) {
        return response.writeHead(403).end();
      }
      const source = await fs.realpath(file);
      if (!source.startsWith(root + path.sep)) return response.writeHead(403).end();
      const body = await fs.readFile(source);
      response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" }).end(body);
    } catch (error) {
      response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
    }
  }
  return { path: "/rrv2_module3/?case=industrial_reach_00350#gym", handle,
    metadata: { build_kind: "owner_production_route", built_assets: builtAssets } };
}

function syntheticCompanion(origin) {
  const token = randomBytes(16).toString("hex");
  const calls = [];
  const launchPreflights = [];
  const launches = [];
  const mesh = syntheticSTL();
  const indexed = syntheticPLY();
  const descriptor = { sha256: sha256(mesh) };
  const server = startServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") {
      if (request.url === "/v1/runs") launchPreflights.push(request.headers.origin);
      return response.writeHead(204).end();
    }
    const authorized = request.headers.authorization === `Bearer ${token}`;
    calls.push({ method: request.method, path: request.url, origin: request.headers.origin,
      authorized, cookie: Boolean(request.headers.cookie) });
    if (request.headers.authorization === "Bearer redirect-synthetic-token") {
      return response.writeHead(307, { Location: `${origin}/synthetic-redirect-leak` }).end();
    }
    const json = (status, body) => response.writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify(body));
    if (!authorized) return json(401, { error: "Invalid synthetic session token" });
    const cases = [CASE, BLOCKED_CASE, CYL_CASE, HASH_CASE];
    if (request.url === "/v1/cases") return json(200, { cases });
    if (request.method === "POST" && request.url === "/v1/runs") {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const { case_id, revision } = JSON.parse(Buffer.concat(body));
      const selection = cases.find(item => item.case_id === case_id && item.revision === revision);
      if (!selection) {
        return json(400, { error: "Unexpected synthetic case revision" });
      }
      const run_id = randomBytes(16).toString("hex");
      launches.push({ runId: run_id, selection });
      return json(202, { ...selection, run_id, status: "queued" });
    }
    const [, run_id, asset, indexedPath] = /^\/v1\/runs\/([a-f\d]{32})(?:\/assets\/([^/]+)(\/indexed)?)?$/.exec(request.url) || [];
    const launch = launches.find(item => item.runId === run_id);
    if (!launch) return json(404, { error: "Synthetic run not found" });
    const blocked = launch.selection === BLOCKED_CASE;
    const remaining = blocked ? "last-valid-stock" : "remaining";
    const display_assets = { blank: descriptor, target: descriptor, [remaining]: descriptor, chip: descriptor, offcut: descriptor };
    if (launch.selection === CYL_CASE) display_assets[remaining] = { ...descriptor, indexed_mesh: { sha256: sha256(indexed) } };
    if (launch.selection === HASH_CASE) display_assets[remaining] = { sha256: "0".repeat(64) };
    if (asset) {
      if (Object.hasOwn(display_assets, asset)) {
        return response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(indexedPath ? indexed : mesh);
      }
      return json(404, { error: "Synthetic asset not found" });
    }
    const sequence = [
      { source_order: 0, after_asset_id: "blank" },
      { source_order: 1, action_id: "synthetic-action", after_asset_id: remaining,
        removed_asset_id: "chip", offcut_asset_id: "offcut", feature_ids:["synthetic-feature"], tool_id:"synthetic-tool", execution_status: "executed", removed_volume_mm3: 12,
        setup_transition: { to_setup_id: "second-setup", carried_stock_asset_id: "blank" } },
    ];
    const failing_step = blocked ? { source_order: 2, reason: FAILURE_REASON } : null;
    if (failing_step) {
      sequence.push({ source_order: 2, action_id: "synthetic-blocked-action", execution_status: "blocked" });
    }
    return json(200, {
      ...launch.selection, run_id, status: blocked ? "blocked" : "completed",
      progress: { last_completed_source_order: 1 },
      manifest: { run_id, initial_stock_asset_id: "blank", target_asset_id: "target", sequence,
        last_valid_stock_asset_id: remaining, failing_step },
      viewer: { initial: { stock_bounds_mm: [[0, 0, 0], [12, 12, 12]], radius_reference: launch.selection === CYL_CASE ? "coaxial_cylinder_surface_and_volume_closure" : "box", axis: { origin_mm: [0,0,0], direction: [0,0,1] }, stock_radius_mm: 6 },
        setups: { "second-setup": { label: "Synthetic second setup" } },
        features:{"synthetic-feature":{label:"Synthetic pocket"}}, tools:{"synthetic-tool":{label:"Synthetic tool"}},
        actions: { "synthetic-action": { label: "Synthetic cut" } } },
      display_assets,
    });
  });
  return { server, token, calls, launches, launchPreflights };
}

async function sampledStock(page) {
  return page.evaluate(() => {
    const { commands, material } = window.shadowApp.snapshot();
    return { count: commands.length, material: JSON.stringify(material) };
  });
}

async function applySampledCut(page, before) {
  const gym = page.locator("#gym");
  await gym.getByRole("button", { name: "Preview next action", exact: true }).click();
  await gym.locator("#apply").click();
  await page.waitForFunction(count => window.shadowApp.snapshot().commands.length === count + 1, before.count);
  const after = await sampledStock(page);
  assert.notEqual(after.material, before.material);
  return after;
}

async function main() {
  const [packages, build, chrome, output, certificate, keyPath, publicKeyPin] = process.argv.slice(2);
  if (!packages || !build || !chrome || !output) {
    throw Error("Expected owner checkout for dependencies, built route directory, Chrome executable and new receipt path");
  }
  if ((certificate || keyPath || publicKeyPin) && !(certificate && keyPath && publicKeyPin)) {
    throw Error("Specify the local HTTPS fixture certificate, key and SPKI pin together");
  }
  const tls = certificate ? { cert: await fs.readFile(certificate), key: await fs.readFile(keyPath) } : null;
  const requireOwner = createRequire(path.join(path.resolve(packages), "package.json"));
  const { chromium } = requireOwner("playwright");
  const { unzipSync, strFromU8 } = requireOwner("fflate");
  const preview = await createBuiltRoute(build);
  let companionOrigin;
  const web = await startServer((request, response) => {
    if (tls) response.setHeader("Content-Security-Policy", ["default-src 'self' blob: data:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:", "style-src 'self' 'unsafe-inline'",
      `connect-src 'self' ${companionOrigin}`].join("; "));
    return preview.handle(request, response);
  }, tls);
  const fixture = syntheticCompanion(web.origin);
  const companion = await fixture.server;
  companionOrigin = companion.origin;
  let browser;
  try {
    const args = ["--no-proxy-server", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
    if (tls) args.push(`--host-resolver-rules=MAP ${SECURE_PREVIEW_HOST} 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${publicKeyPin}`);
    browser = await chromium.launch({ executablePath: chrome, args });
    const context = await browser.newContext({acceptDownloads:true});
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, "ShadowView", { configurable:true, set(value) {
        const Base = value.View;
        value.View = class extends Base { constructor(container) { super(container); if (container.getAttribute("aria-label") === "Replay stock and removal") window.__syntheticReplayView = this; } };
        Object.defineProperty(window, "ShadowView", { value, writable:true, configurable:true });
      }});
    });
    let loopbackPermission;
    if (tls) {
      const session = await context.newCDPSession(page);
      const { targetInfo: { browserContextId } } = await session.send("Target.getTargetInfo");
      assert(browserContextId);
      await session.send("Browser.setPermission", { origin: web.origin, browserContextId,
        permission: { name: "loopback-network" }, setting: "granted" });
    }
    const pageErrors = [];
    const outsideOrigins = new Set();
    const isOutside = request => {
      const url = new URL(request.url());
      return ["http:", "https:"].includes(url.protocol) && ![web.origin, companion.origin].includes(url.origin);
    };
    const redirectRequests = [];
    await page.context().addCookies([{ url: companion.origin, name: "synthetic_cookie", value: "local" }]);
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("request", request => {
      if (request.url() === `${web.origin}/synthetic-redirect-leak`) redirectRequests.push(request.url());
      if (isOutside(request)) outsideOrigins.add(new URL(request.url()).origin);
    });
    // The secure fixture uses its CSP and resolver to keep Chrome's CORS path free of interception.
    if (!tls) await page.route("**/*", route => isOutside(route.request()) ? route.abort("blockedbyclient") : route.continue());
    await page.goto(new URL(preview.path, web.origin).href);
    if (tls) {
      loopbackPermission = await page.evaluate(async () => {
        if (!window.isSecureContext) throw new Error("Expected a secure Module 3 preview context");
        return (await navigator.permissions.query({ name: "loopback-network" })).state;
      });
      assert.equal(loopbackPermission, "granted");
    }
    await page.waitForFunction(() => document.querySelector("#gym[data-runtime='industrial-setup-1']")
      && window.shadowApp?.snapshot().webgl === true);
    await page.locator("#gym").getByRole("button", { name: "Download current geometry (STL)", exact: true }).waitFor();
    const sampled = await applySampledCut(page, await sampledStock(page));
    const getDownload = async label => { const pending=page.waitForEvent("download",{timeout:60000});await page.getByRole("button",{name:label,exact:true}).click();const download=await pending;const files=unzipSync(await fs.readFile(await download.path()));return {name:download.suggestedFilename(),files,manifest:JSON.parse(strFromU8(files["manifest.json"]))}; };
    const currentDownload=await getDownload("Download current geometry (STL)");assert.equal(currentDownload.name,"current-geometry.zip");assert(currentDownload.files[currentDownload.manifest.steps[0].stock_before]);
    const endpoint = page.getByLabel("Companion URL", { exact: true });
    const key = page.getByLabel("Session token", { exact: true });
    const connect = page.getByRole("button", { name: "Connect", exact: true });
    const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
    const replay = page.getByRole("region", { name: "Strategic workplan replay" });
    assert.equal(fixture.calls.length, 0, "The companion received a request before Connect");
    await page.locator(".module3-replay-connection form").evaluate(form => {
      form.dataset.submitCount = "0";
      form.addEventListener("submit", () => { form.dataset.submitCount = String(Number(form.dataset.submitCount) + 1); });
    });
    const closeConnection = async () => {
      const form = page.locator(".module3-replay-connection form");
      const submits = await form.getAttribute("data-submit-count");
      await disconnect.click();
      assert.equal(await form.getAttribute("data-submit-count"), submits, "Disconnect submitted the connection form");
      await replay.waitFor({ state: "detached" });
    };

    await endpoint.fill("https://example.invalid");
    await connect.click();
    await page.getByRole("alert").filter({ hasText: /loopback/i }).waitFor();
    assert.equal(fixture.calls.length, 0);
    assert(!outsideOrigins.has("https://example.invalid"));
    await endpoint.fill(companion.origin);
    if (tls) {
      await connect.click();
      await page.getByRole("alert").filter({ hasText: /session token is required/i }).waitFor();
      assert.equal(fixture.calls.length, 0, "Remote-origin connection attempted a request without a token");
    }
    await key.fill("incorrect-synthetic-token");
    await connect.click();
    await replay.getByRole("alert").filter({ hasText: "Invalid synthetic session token" }).waitFor();
    await closeConnection();
    await endpoint.fill(companion.origin);
    await key.fill("redirect-synthetic-token");
    await connect.click();
    await replay.locator("[data-replay-transport-error]").waitFor();
    assert.deepEqual(redirectRequests, [], "The companion redirected an authenticated replay request");
    await closeConnection();
    await endpoint.fill(companion.origin);
    await key.fill(fixture.token);
    await connect.click();
    const cases = replay.getByRole("combobox", { name: "Workplan case" });
    await cases.locator("option").filter({hasText:CASE.label}).waitFor({ state: "attached" });
    assert.match(await cases.locator("option").first().innerText(), /synthetic-box.*a{64}/);
    assert.deepEqual(await sampledStock(page), sampled, "Connecting changed accepted Gym stock");
    const step = replay.getByRole("combobox", { name: "Workplan step" });
    const run = replay.getByRole("button", { name: "Run Workplan" });
    for (let number = 1; number <= 2; number++) {
      await run.click();
      const receipt = replay.locator("[data-replay-status='completed']");
      await receipt.waitFor();
      assert.equal(await receipt.getAttribute("data-run-id"), fixture.launches[number - 1].runId);
      await replay.locator("[data-displayed-order='0']").waitFor();
      const cameraBefore=await page.evaluate(()=>({position:window.__syntheticReplayView.camera.position.toArray(),scale:window.__syntheticReplayView.scale,zoom:window.__syntheticReplayView.camera.zoom}));
      assert.deepEqual(await page.evaluate(()=>{const v=window.__syntheticReplayView;return {type:v.meta.radius_reference,edges:v.group.children.filter(o=>o.material?.isLineDashedMaterial).length};}),{type:"box",edges:12});
      await step.selectOption("1:setup");
      await replay.locator("[data-displayed-order='1'][data-displayed-phase='setup']").waitFor();
      assert.match(await replay.innerText(),/Synthetic second setup/);
      await step.selectOption("1");
      await replay.locator("[data-displayed-order='1'][data-displayed-action='synthetic-action']").waitFor();
      assert.match(await replay.innerText(), /Synthetic pocket/);assert.match(await replay.innerText(), /Synthetic tool/);
      assert.deepEqual(await sampledStock(page), sampled, "Strategic replay changed accepted Gym stock");
      const visual=await page.evaluate(()=>({camera:{position:window.__syntheticReplayView.camera.position.toArray(),scale:window.__syntheticReplayView.scale,zoom:window.__syntheticReplayView.camera.zoom},roles:window.__syntheticReplayView.group.children.filter(o=>o.isMesh).map(o=>o.userData.replayRole)}));
      assert.deepEqual(visual.camera,cameraBefore);assert(visual.roles.includes("offcut"));assert(visual.roles.includes("removed"));
    }
    const runId = await replay.locator("[data-replay-status='completed']").getAttribute("data-run-id");
    const nextSampled = await applySampledCut(page, sampled);
    assert.equal(await replay.locator("[data-replay-status='completed']").getAttribute("data-run-id"), runId);
    const sequenceDownload=await getDownload("Download sequence geometry (STL)");assert.equal(sequenceDownload.name,"sequence-geometry.zip");assert.equal(sequenceDownload.manifest.steps.length,nextSampled.count);assert(sequenceDownload.files[sequenceDownload.manifest.final_stock]);
    await cases.selectOption(`${CYL_CASE.case_id}:${CYL_CASE.revision}`);
    await run.click();await replay.locator("[data-replay-status='completed']").waitFor();
    await step.selectOption("1");await replay.locator("[data-displayed-order='1'][data-displayed-phase='after']").waitFor();
    const indexedView=await page.evaluate(()=>{const v=window.__syntheticReplayView,m=v.group.children.find(o=>o.userData.replayRole==="remaining");return {outline:v.meta.radius_reference,outlineCurves:v.group.children.filter(o=>o.material?.isLineDashedMaterial&&o.geometry.attributes.position.count===97).length,positions:m.userData.indexedMesh?.positions.constructor.name,indices:m.userData.indexedMesh?.indices.constructor.name,precise:m.userData.indexedMesh?.positions[3],faces:m.userData.indexedMesh?.indices.length};});
    assert.deepEqual(indexedView,{outline:"coaxial_cylinder_surface_and_volume_closure",outlineCurves:2,positions:"Float64Array",indices:"Uint32Array",precise:12.00000000001,faces:12});
    await cases.selectOption(`${HASH_CASE.case_id}:${HASH_CASE.revision}`);
    await run.click();await replay.locator("[data-replay-status='completed']").waitFor();
    await step.selectOption("1");await replay.getByRole("alert").filter({hasText:"SHA-256 mismatch"}).waitFor();
    assert.equal(await page.evaluate(()=>window.__syntheticReplayView.group.children.length),0,"hash failure retained stale geometry");
    await cases.selectOption(`${BLOCKED_CASE.case_id}:${BLOCKED_CASE.revision}`);
    await run.click();
    const blocked = replay.locator("[data-replay-status='blocked']");
    await blocked.waitFor();
    const blockedRunId = await blocked.getAttribute("data-run-id");
    assert.equal(blockedRunId, fixture.launches[4].runId);
    assert.match(await blocked.innerText(), /Step 1 reached/);
    await replay.getByRole("alert").filter({ hasText: `Step 2 · ${FAILURE_REASON}` }).waitFor();
    await replay.locator("[data-displayed-order='0']").waitFor();
    const beforeBlockedFrame = fixture.calls.length;
    await step.selectOption("2");
    await replay.locator("[data-displayed-order='2'][data-displayed-action='synthetic-blocked-action']").waitFor();
    const blockedAssetPrefix = `/v1/runs/${blockedRunId}/assets/`;
    const blockedAssets = fixture.calls.slice(beforeBlockedFrame).filter(call => call.path.startsWith(blockedAssetPrefix))
      .map(call => call.path.slice(blockedAssetPrefix.length));
    assert(blockedAssets.includes("last-valid-stock"), "The blocked frame did not load its last valid stock");
    assert(blockedAssets.every(asset => ["last-valid-stock", "target"].includes(asset)),
      "The blocked frame loaded unexpected geometry");
    assert.deepEqual(await sampledStock(page), nextSampled, "A blocked replay changed accepted Gym stock");
    await closeConnection();
    assert.equal(await key.inputValue(), "");
    const foundToken = await page.evaluate(token => [localStorage, sessionStorage].some(store =>
      Object.values(store).some(value => value.includes(token))), fixture.token);
    assert.equal(foundToken, false);
    assert.equal(fixture.launches.length, 5);
    assert.equal(new Set(fixture.launches.map(item => item.runId)).size, fixture.launches.length);
    assert.equal(fixture.calls.filter(call => !call.authorized).length, 2);
    assert(!fixture.calls.some(call => call.cookie));
    assert.deepEqual(pageErrors, []);
    if (tls) {
      assert(fixture.launchPreflights.includes(web.origin), "No launch preflight from the secure preview");
      assert(fixture.calls.every(call => call.origin === web.origin), "A replay request had a different origin");
      assert.deepEqual([...outsideOrigins], [], "Secure preview contacted an outside origin");
    }
    const report = { schema_version: 1, scope: "Production route build with a local synthetic companion",
      browser: browser.version(), safe_connect: true, accepted_stock_isolated: true,
      fresh_synthetic_run_count: fixture.launches.length,
      coverage: { setup_transfer:true, box_outline:true, cylinder_outline:true, offcut:true, indexed_precision:true, sha256_rejection:true, current_and_sequence_downloads:true, camera_stable:true },
      blocked_run: { run_id: blockedRunId, source_order: 2, reason: FAILURE_REASON,
        last_valid_stock_asset_id: "last-valid-stock", selected_frame_asset_requests: [...new Set(blockedAssets)] },
      built_assets: preview.metadata.built_assets,
      replay_calls: fixture.calls, outside_origins_blocked: [...outsideOrigins],
    };
    if (tls) report.https_preview = { origin: web.origin, secure_context: true, loopback_permission: loopbackPermission,
      token_required_before_request: true, launch_preflight_origins: [...new Set(fixture.launchPreflights)] };
    await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.log("Built Module 3 route: two completed and one blocked replay, last valid stock and independent Gym verified");
  } finally {
    await browser?.close();
    await Promise.all([companion.close(), web.close()]);
  }
}

module.exports = { createBuiltRoute };
if (require.main === module) {
  main().catch(error => { globalThis.console.error(error); process.exitCode = 1; });
}
