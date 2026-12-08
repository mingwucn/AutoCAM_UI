import React, { useEffect, useId, useRef, useState } from "react";
import { decodeIndexedStockPly, toShadowViewTriangles } from "./module3_indexed_stock.mjs";
import { resolveReplayFrame } from "./module3_replay_client.mjs";

const ROLES = ["remaining", "target", "holding", "removed", "offcut"];
const caseKey = ({ case_id, revision }) => `${case_id}:${revision}`;

function combineMeshes(meshes) {
  if (meshes.length < 2) return meshes[0];
  const length = meshes.reduce((size, mesh) => size + mesh.positions.length, 0);
  const positions = new Float32Array(length);
  const normals = new Float32Array(length);
  let offset = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, offset);
    normals.set(mesh.normals, offset);
    offset += mesh.positions.length;
  }
  return { positions, normals };
}

function meshBounds({ positions }) {
  const lower = [Infinity, Infinity, Infinity];
  const upper = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < positions.length; index++) {
    const axis = index % 3;
    lower[axis] = Math.min(lower[axis], positions[index]);
    upper[axis] = Math.max(upper[axis], positions[index]);
  }
  return [lower, upper];
}

function displayPlan(snapshot, frame, phase) {
  if (!frame?.assets.remaining) return null;
  const info = { ...frame.info };
  const originStock = info.stock_asset_id ?? snapshot.manifest.initial_stock_asset_id;
  const assets = Object.fromEntries(ROLES.map(role => [role, [frame.assets[role]].flat().filter(Boolean)]));
  const needed = new Set(Object.values(assets).flat());
  if (!info.stock_bounds_mm && originStock) needed.add(originStock);
  const descriptors = Object.fromEntries([...needed].map(id => [id, snapshot.display_assets[id]]));
  return { runId: snapshot.run_id, order: frame.row.source_order, phase, actionId: frame.row.action_id,
    info, assets, originStock, descriptors };
}

function stepChoices(sequence) {
  return sequence.flatMap(row => {
    const order = row.source_order;
    const label = `Step ${order}`;
    const after = { key: String(order), order, phase: "after", label };
    if (!row.setup_transition) return [after];
    const setup = { ...after, phase: "setup", label: `${label} · Setup` };
    if (row.execution_status === "setup" || !row.action_id) return [setup];
    return [{ ...setup, key: `${order}:setup` }, { ...after, label: `${label} · After cut` }];
  });
}

async function loadDisplay(plan, client, decodeSTL, signal) {
  const meshes = Object.fromEntries(await Promise.all(Object.keys(plan.descriptors).map(async id => {
    const source = await client.asset(plan.runId, id, plan.descriptors, signal);
    const mesh = source.format === "ply" ? toShadowViewTriangles(decodeIndexedStockPly(source.bytes)) : decodeSTL(source.bytes);
    if (!mesh.positions.length || mesh.positions.length !== mesh.normals.length) {
      throw new Error(`Invalid geometry for ${id}`);
    }
    return [id, mesh];
  })));
  if (!plan.info.stock_bounds_mm) plan.info.stock_bounds_mm = meshBounds(meshes[plan.originStock]);
  return { info: plan.info, ...Object.fromEntries(ROLES.map(role => [role, combineMeshes(plan.assets[role].map(id => meshes[id]))])) };
}

const volume = value => Number.isFinite(value) ? `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value)} mm³` : "—";

export function Module3ReplayPanel({ client, createView, decodeSTL }) {
  const labelId = useId();
  const target = useRef(null);
  const view = useRef(null);
  const request = useRef(null);
  const lastRun = useRef(null);
  const [cases, setCases] = useState([]);
  const [selected, setSelected] = useState("");
  const [snapshot, setSnapshot] = useState(null);
  const [active, setActive] = useState(false);
  const [stepKey, setStepKey] = useState(null);
  const [error, setError] = useState("");
  const [displayError, setDisplayError] = useState("");
  const [shown, setShown] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    client.cases(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setCases(result);
      setSelected(result.length ? caseKey(result[0]) : "");
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [client]);

  useEffect(() => {
    try {
      const instance = createView(target.current);
      view.current = instance;
      return () => {
        instance.dispose();
        instance.renderer.domElement.remove();
        view.current = null;
      };
    } catch (failure) {
      setError(failure.message);
      return undefined;
    }
  }, [createView]);

  const sequence = snapshot?.manifest?.sequence ?? [];
  const choices = stepChoices(sequence);
  const step = choices.find(item => item.key === stepKey) ?? choices[0];
  const frame = step ? resolveReplayFrame(snapshot, step.order, { phase: step.phase }) : null;
  // An unchanged receipt row can be polled repeatedly while a later cut is running.
  const renderKey = JSON.stringify(displayPlan(snapshot, frame, step?.phase));
  useEffect(() => {
    const plan = JSON.parse(renderKey);
    if (!plan || !view.current) return undefined;
    const controller = new AbortController();
    setDisplayError("");
    setShown(null);
    view.current.clear();
    view.current.draw();
    loadDisplay(plan, client, decodeSTL, controller.signal).then(payload => {
      if (controller.signal.aborted || !view.current) return;
      view.current.updateBrep(payload, { keepCamera: lastRun.current === plan.runId });
      lastRun.current = plan.runId;
      setShown({ order: plan.order, phase: plan.phase, actionId: plan.actionId });
    }).catch(failure => { if (!controller.signal.aborted) setDisplayError(failure.message); });
    return () => controller.abort();
  }, [client, createView, decodeSTL, renderKey]);

  function clearRun() {
    request.current?.abort();
    setSnapshot(null);
    setStepKey(null);
    setActive(false);
    setError("");
    setDisplayError("");
    setShown(null);
    if (view.current) {
      view.current.clear();
      view.current.draw();
    }
  }

  async function start() {
    const selection = cases.find(candidate => caseKey(candidate) === selected);
    if (!selection) return;
    clearRun();
    const controller = new AbortController();
    request.current = controller;
    setActive(true);
    function accept(status) {
      if (controller.signal.aborted) return;
      if (caseKey(status) !== caseKey(selection)) throw new Error("Replay response is for a different workplan revision");
      setSnapshot(status);
    }
    try {
      const receipt = await client.start(selection, controller.signal);
      if (controller.signal.aborted) return;
      accept(receipt);
      await client.watch(receipt.run_id, { signal: controller.signal, onStatus: accept });
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message);
    } finally {
      if (!controller.signal.aborted) setActive(false);
    }
  }

  const failure = snapshot?.manifest?.failing_step;
  const progress = snapshot?.progress?.last_completed_source_order;
  const details = frame?.row;
  const setupOnly = step?.phase === "setup";
  const status = snapshot?.status ?? (active ? "launching" : "ready");
  return <section aria-labelledby={labelId}>
    <h2 id={labelId}>Strategic workplan replay</h2>
    <label>Workplan case <select value={selected} onChange={event => { clearRun(); setSelected(event.target.value); }}>
      {!cases.length && <option value="">No workplans loaded</option>}
      {cases.map(item => <option key={caseKey(item)} value={caseKey(item)}>{item.label} ({item.case_id} &#183; {item.revision})</option>)}
    </select></label>{" "}
    <button type="button" onClick={start} disabled={!selected || active}>Run Workplan</button>
    <p role="status" data-replay-status={status} data-run-id={snapshot?.run_id}>
      {status}{progress != null && ` · Step ${progress} reached`}
    </p>
    {failure && <p role="alert">Step {failure.source_order} · {failure.reason ?? "Execution stopped"}</p>}
    {!failure && snapshot?.manifest?.diagnostic && <p role="alert">{snapshot.manifest.diagnostic}</p>}
    {error && <p role="alert" data-replay-transport-error="true">{error}</p>}
    <label>Workplan step <select value={step?.key ?? ""} disabled={!choices.length}
      onChange={event => setStepKey(event.target.value)}>
      {!choices.length && <option value="">No replay steps</option>}
      {choices.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
    </select></label>
    {details && <dl>
      <dt>Operation</dt><dd>{setupOnly ? "Setup transition" : frame.operation?.label ?? (details.source_order === 0 ? "Initial stock" : "—")}</dd>
      <dt>Setup</dt><dd>{frame.setup?.fixture_label ?? frame.setup?.label ?? "—"}</dd>
      <dt>Feature</dt><dd>{frame.features.map(feature => feature.label ?? feature.id).join(", ") || "—"}</dd>
      <dt>Tool</dt><dd>{frame.tool?.label ?? "—"}</dd>
      <dt>Removed volume</dt><dd>{volume(setupOnly ? 0 : details.removed_volume_mm3)}</dd>
      {frame.assets.offcut && <><dt>Offcut volume</dt><dd>{volume(details.offcut_volume_mm3)}</dd></>}
      {frame.assets.remaining && !shown && !displayError && <><dt>Stock view</dt><dd>Loading geometry</dd></>}
    </dl>}
    {displayError && <p role="alert">{displayError}</p>}
    <div ref={target} aria-label="Replay stock and removal" style={{ width: "100%", height: 420 }}
      data-displayed-order={shown?.order} data-displayed-phase={shown?.phase} data-displayed-action={shown?.actionId} />
  </section>;
}
