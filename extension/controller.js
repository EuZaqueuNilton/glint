import { clickAt, movePointer, setActivityOverlay } from './pointer.js';
import { runBatch } from './batch.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function failure(code, message) { return Object.assign(new Error(message), { code }); }

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'combobox', 'radio',
  'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'switch', 'option', 'heading', 'treeitem',
]);

const ACTION_LABELS = {
  snapshot: 'lendo estrutura',
  act: 'interagindo',
  batch: 'executando lote',
  wait_for: 'aguardando página',
  assert: 'verificando',
  evaluate: 'executando script',
  extract: 'extraindo dados',
  storage: 'inspecionando storage',
  screenshot: 'capturando tela',
  emulate: 'emulando ambiente',
  network_mock: 'interceptando rede',
  cdp: 'executando CDP',
};

export function createController({
  api,
  requireTab,
  ensureDebugger,
  adopt,
  diagnostics,
  tabLifecycle = {},
  getTabOverlay = async () => ({ groupTitle: 'AI', colorHex: '#3b82f6', glowEnabled: true }),
  followActions = async () => false,
  sanitize = String,
}) {
  const references = new Map();
  const sessions = new Map();
  const contexts = new Map();
  const rules = new Map();
  const changedTabs = new Set();
  const downloads = new Map();
  const dialogs = new Map();
  const pendingDownloadUrls = new Map();
  const inflightRequests = new Map();
  const lastNetworkActivity = new Map();
  let lastCleanup = null;
  const heldKeys = new Map();
  const dragData = new Map();
  const deviceMetrics = new Map();
  const tabQueues = new Map();
  const activeByTab = new Map();
  let generation = 0;
  let paused = false;
  let stopped = false;
  let sequence = 0;
  let preparedBatch = null;
  let waiters = [];

  const inFlight = new Set();
  const command = (target, method, params = {}) => new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error, value) => {
      if (finished) return; finished = true; clearTimeout(timer); inFlight.delete(cancel);
      error ? reject(error) : resolve(value);
    };
    const cancel = () => finish(failure('CANCELLED', 'Execution cancelled; a command already sent may have taken effect.'));
    const timer = setTimeout(() => finish(failure('TIMEOUT', `Browser command ${method} timed out.`)), 30000);
    inFlight.add(cancel);
    Promise.resolve().then(() => api.debugger.sendCommand(target, method, params)).then((value) => finish(null, value), (error) => finish(error));
  });
  const sessionKey = (target) => `${target.tabId}:${target.sessionId || 'root'}`;
  const wake = () => { for (const resolve of waiters.splice(0)) resolve(); };
  async function checkpoint(epoch = generation) {
    if (stopped || epoch !== generation) throw failure('CANCELLED', 'Execution cancelled.');
    while (paused) {
      await new Promise((resolve) => waiters.push(resolve));
      if (stopped || epoch !== generation) throw failure('CANCELLED', 'Execution cancelled.');
    }
  }
  async function releaseInputs() {
    for (const [tabId, keys] of heldKeys) {
      for (const key of keys) await command({ tabId }, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' }).catch(() => {});
    }
    heldKeys.clear();
    for (const tabId of changedTabs) {
      await command({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: 'left', buttons: 0 }).catch(() => {});
      await command({ tabId }, 'Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
    }
  }
  async function cleanup() {
    await releaseInputs();
    const errors = [];
    for (const tabId of changedTabs) {
      const target = { tabId };
      for (const child of allTargets(tabId).filter((t) => t.sessionId)) {
        try { await command(child, 'Fetch.disable'); } catch (error) { errors.push({ tab_id: tabId, method: 'Fetch.disable (frame)', message: sanitize(error.message) }); }
      }
      for (const [method, params] of [
        ['Fetch.disable', {}], ['Input.setInterceptDrags', { enabled: false }], ['Input.cancelDragging', {}], ['Emulation.clearDeviceMetricsOverride', {}],
        ['Emulation.setTouchEmulationEnabled', { enabled: false }],
        ['Emulation.setFocusEmulationEnabled', { enabled: false }],
        ['Emulation.clearGeolocationOverride', {}], ['Emulation.setTimezoneOverride', { timezoneId: '' }],
        ['Emulation.setEmulatedMedia', { features: [] }],
        ['Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
      ]) {
        try { await command(target, method, params); }
        catch (error) { errors.push({ tab_id: tabId, method, message: sanitize(error.message) }); }
      }
      if (!tabLifecycle.finishSession) {
        await setActivityOverlay(api.debugger, tabId, { active: false, mode: 'done', glowEnabled: false, fadeAfterMs: 0 }).catch(() => {});
      }
    }
    await tabLifecycle.finishSession?.().catch(() => {});
    rules.clear(); changedTabs.clear(); deviceMetrics.clear();
    lastCleanup = { restored: errors.length === 0, errors };
    return lastCleanup;
  }
  async function control(action) {
    if (action === 'pause') paused = true;
    else if (action === 'resume') { paused = false; stopped = false; wake(); }
    else if (action === 'stop') {
      generation++; paused = false; stopped = true; wake();
      for (const cancel of [...inFlight]) cancel();
      for (const tabId of dialogs.keys()) await command({ tabId }, 'Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      for (const tabId of changedTabs) await command({ tabId }, 'Runtime.terminateExecution').catch(() => {});
      await releaseInputs();
      await Promise.allSettled([...tabQueues.values()]);
      return { ...status(), cleanup: await cleanup() };
    } else throw failure('INVALID_ARGUMENT', 'Unknown execution control.');
    return status();
  }
  function status() {
    const activeTasks = [...activeByTab.values()];
    return {
      paused,
      stopped,
      current: activeTasks[0] || null,
      active_tasks: activeTasks,
      queued_sequence: sequence,
      last_cleanup: lastCleanup,
      capabilities: [
        'frames', 'shadow_dom', 'coordinates', 'mouse', 'keyboard', 'touch', 'upload',
        'downloads', 'dialogs', 'evaluate', 'cdp', 'network_mock', 'emulation', 'batch',
        'tab_groups', 'per_tab_parallel', 'edge_glow', 'extract', 'storage', 'network_idle',
      ],
    };
  }
  function queue(method, params, handler) {
    const epoch = generation;
    const id = ++sequence;
    const queueKey = Number.isInteger(params?.tab_id) ? params.tab_id : 'global';
    const previous = tabQueues.get(queueKey) || Promise.resolve();
    const run = previous.then(async () => {
      await checkpoint(epoch);
      const taskInfo = { id, method, tab_id: params.tab_id ?? null, action: params.action ?? null };
      activeByTab.set(queueKey, taskInfo);
      const overlayTabId = Number.isInteger(params?.tab_id) && method !== 'screenshot' && !(method === 'tab' && params.action === 'close')
        ? params.tab_id
        : null;
      let overlayInfo = null;
      if (overlayTabId) {
        try {
          overlayInfo = await getTabOverlay(overlayTabId);
          const actionText = params.action || ACTION_LABELS[method] || method;
          const label = `${overlayInfo.groupTitle || 'AI'} · ${actionText}`;
          await setActivityOverlay(api.debugger, overlayTabId, {
            active: true,
            mode: 'active',
            label,
            colorHex: overlayInfo.colorHex,
            glowEnabled: overlayInfo.glowEnabled !== false,
          });
        } catch {}
      }
      try {
        const value = await handler(() => checkpoint(epoch));
        await checkpoint(epoch);
        return value;
      } finally {
        activeByTab.delete(queueKey);
        if (overlayTabId && overlayInfo) {
          const latestInfo = await getTabOverlay(overlayTabId).catch(() => overlayInfo);
          if (latestInfo?.holdSession) {
            setActivityOverlay(api.debugger, overlayTabId, {
              active: false,
              mode: 'standby',
              label: `${latestInfo.groupTitle || 'AI'} · em sessão`,
              colorHex: latestInfo.colorHex,
              glowEnabled: latestInfo.glowEnabled !== false,
              fadeAfterMs: 0,
            }).catch(() => {});
          } else {
            setActivityOverlay(api.debugger, overlayTabId, {
              active: false,
              mode: 'done',
              label: `${latestInfo?.groupTitle || overlayInfo.groupTitle || 'AI'} · concluído`,
              colorHex: latestInfo?.colorHex || overlayInfo.colorHex,
              glowEnabled: (latestInfo?.glowEnabled ?? overlayInfo.glowEnabled) !== false,
              fadeAfterMs: 1400,
            }).catch(() => {});
          }
        }
        if (params.tab_id) for (const target of allTargets(params.tab_id)) await command(target, 'Runtime.releaseObjectGroup', { objectGroup: 'ai' }).catch(() => {});
      }
    });
    const settled = run.catch(() => {});
    tabQueues.set(queueKey, settled);
    settled.finally(() => {
      if (tabQueues.get(queueKey) === settled) tabQueues.delete(queueKey);
    });
    return run;
  }
  async function activate(tabId) {
    const tab = await api.tabs.update(tabId, { active: true });
    await api.windows.update(tab.windowId, { focused: true });
    changedTabs.add(tabId);
  }
  async function prepare(p, focus = false) {
    const cached = preparedBatch?.get(p.tab_id);
    if (cached?.focus === focus) return cached.tab;
    const tab = await requireTab(p.tab_id, p.allow_existing);
    if (!tab.mcpOwned && p.allow_existing) await adopt(tab.id);
    changedTabs.add(tab.id);
    if (focus) await activate(tab.id);
    await ensureDebugger(tab.id);
    await command({ tabId: tab.id }, 'Emulation.setFocusEmulationEnabled', { enabled: !focus });
    await command({ tabId: tab.id }, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    preparedBatch?.set(p.tab_id, { tab, focus });
    return tab;
  }
  function invalidate(tabId) { references.delete(tabId); preparedBatch?.delete(tabId); }
  function allTargets(tabId) {
    return [{ tabId }, ...[...sessions.values()].filter((s) => s.target.tabId === tabId).map((s) => s.target)];
  }
  async function frames(tabId) {
    const result = [];
    for (const target of allTargets(tabId)) {
      try {
        const tree = await command(target, 'Page.getFrameTree');
        const visit = (node) => {
          const contextId = contexts.get(sessionKey(target))?.get(node.frame.id);
          result.push({ frame_id: node.frame.id, parent_id: node.frame.parentId || null, url: sanitize(node.frame.url), target, context_id: contextId });
          for (const child of node.childFrames || []) visit(child);
        };
        visit(tree.frameTree);
      } catch (error) { if (!target.sessionId) throw error; }
    }
    return [...new Map(result.map((f) => [f.frame_id, f])).values()];
  }
  async function frameContext(p) {
    if (!p.frame_id) return { target: { tabId: p.tab_id } };
    const frame = (await frames(p.tab_id)).find((f) => f.frame_id === p.frame_id);
    if (!frame) throw failure('STALE_TARGET', 'Frame no longer exists; take a fresh snapshot.');
    if (frame.context_id === undefined && frame.parent_id && !frame.target.sessionId) throw failure('STALE_TARGET', 'Frame execution context is not ready; take a fresh snapshot.');
    return { target: frame.target, contextId: frame.context_id };
  }
  async function evaluate(p) {
    const { target, contextId } = await frameContext(p);
    const response = await command(target, 'Runtime.evaluate', {
      expression: p.expression, contextId, awaitPromise: true, returnByValue: p.return_by_value !== false,
      timeout: Math.min(p.timeout_ms || 10000, 30000), objectGroup: 'ai',
    });
    if (response.exceptionDetails) throw failure('JAVASCRIPT_ERROR', response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result;
  }
  async function call(ref, fn, args = []) {
    let resolved;
    try { resolved = await command(ref.target, 'DOM.resolveNode', { backendNodeId: ref.backendNodeId, executionContextId: ref.contextId, objectGroup: 'ai' }); }
    catch (error) { if (error.code === 'CANCELLED' || error.code === 'TIMEOUT') throw error; throw failure('STALE_TARGET', 'Element no longer exists; take a fresh snapshot.'); }
    if (!resolved.object?.objectId) throw failure('STALE_TARGET', 'Element no longer exists; take a fresh snapshot.');
    const response = await command(ref.target, 'Runtime.callFunctionOn', {
      objectId: resolved.object.objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true,
    });
    if (response.exceptionDetails) {
      const message = response.exceptionDetails.exception?.description || response.exceptionDetails.text;
      throw failure(/obstructed/i.test(message) ? 'ELEMENT_OBSTRUCTED' : /not visible/i.test(message) ? 'ELEMENT_NOT_VISIBLE' : 'ELEMENT_ERROR', message);
    }
    return response.result?.value;
  }
  async function resolve(p) {
    if (p.uid) {
      const ref = references.get(p.tab_id)?.get(p.uid);
      if (!ref) throw failure('STALE_TARGET', 'Unknown or stale uid; take a fresh browser_snapshot.');
      return ref;
    }
    if (!p.selector) return null;
    const { target, contextId } = await frameContext(p);
    const result = await evaluate({ ...p, return_by_value: false, expression: `(${function (selector) {
      function find(root) {
        const own = root.querySelector(selector); if (own) return own;
        for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const found = find(el.shadowRoot); if (found) return found; } }
        return null;
      }
      return find(document);
    }.toString()})(${JSON.stringify(p.selector)})` });
    if (!result.objectId || result.subtype === 'null') throw failure('ELEMENT_NOT_FOUND', 'Selector did not match an element.');
    const { node } = await command(target, 'DOM.describeNode', { objectId: result.objectId });
    return { target, contextId, backendNodeId: node.backendNodeId, frame_id: p.frame_id };
  }
  async function frameOffset(tabId, frameId) {
    if (!frameId) return { x: 0, y: 0 };
    const list = await frames(tabId);
    const frame = list.find((f) => f.frame_id === frameId);
    if (!frame?.parent_id) return { x: 0, y: 0 };
    const parent = list.find((f) => f.frame_id === frame.parent_id);
    if (!parent) throw failure('STALE_TARGET', 'Parent frame disappeared.');
    const { backendNodeId } = await command(parent.target, 'DOM.getFrameOwner', { frameId });
    await command(parent.target, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const own = await call({ target: parent.target, backendNodeId, contextId: parent.context_id }, function () {
      const r = this.getBoundingClientRect(); return { x: r.left + this.clientLeft, y: r.top + this.clientTop };
    });
    const offset = await frameOffset(tabId, parent.frame_id);
    return { x: own.x + offset.x, y: own.y + offset.y };
  }
  async function point(p, ref) {
    if (!ref) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw failure('INVALID_ARGUMENT', 'Provide uid, selector, or x and y.');
      const { cssVisualViewport: viewport } = await command({ tabId: p.tab_id }, 'Page.getLayoutMetrics');
      if (p.x >= viewport.clientWidth || p.y >= viewport.clientHeight) throw failure('OUTSIDE_VIEWPORT', 'Coordinates are outside the viewport.');
      return { x: p.x, y: p.y };
    }
    await command(ref.target, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: ref.backendNodeId });
    await sleep(80);
    const position = await call(ref, function () {
      const rect = this.getBoundingClientRect();
      const x = Math.max(0, rect.left) + (Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) / 2;
      const y = Math.max(0, rect.top) + (Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top)) / 2;
      if (!rect.width || !rect.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || getComputedStyle(this).visibility === 'hidden') throw new Error('Element is not visible.');
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y);
      if (hit !== this && !this.contains(hit) && !this.getRootNode().host?.contains(hit)) throw new Error('Element is obstructed.');
      if (this.disabled) throw new Error('Element is disabled.');
      return { x, y };
    });
    const offset = await frameOffset(p.tab_id, ref.frame_id);
    return { x: position.x + offset.x, y: position.y + offset.y };
  }
  async function snapshot(p) {
    await prepare(p);
    const list = await frames(p.tab_id);
    const refs = new Map();
    const nodes = [];
    const errors = [];
    const revision = ++sequence;
    const searchNeedle = p.search ? String(p.search).trim().toLowerCase() : '';
    let scopeBackendIds = null;

    if (p.selector) {
      const scoped = await resolve({ tab_id: p.tab_id, selector: p.selector, frame_id: p.frame_id });
      const { target } = await frameContext(p);
      const docTree = await command(target, 'DOM.getDocument', { depth: -1, pierce: true }).catch(() => null);
      if (docTree?.root) {
        scopeBackendIds = new Set();
        const collectSubtree = (node, inside) => {
          const match = inside || node.backendNodeId === scoped.backendNodeId;
          if (match && node.backendNodeId) scopeBackendIds.add(node.backendNodeId);
          for (const child of node.children || []) collectSubtree(child, match);
          for (const shadow of node.shadowRoots || []) collectSubtree(shadow, match);
          if (node.contentDocument) collectSubtree(node.contentDocument, match);
        };
        collectSubtree(docTree.root, false);
      }
    }

    for (const frame of list) {
      if (p.frame_id && p.frame_id !== frame.frame_id) continue;
      try {
        const response = await command(frame.target, 'Accessibility.getFullAXTree', { frameId: frame.frame_id });
        for (const node of response.nodes || []) {
          if (node.ignored || !node.backendDOMNodeId || nodes.length >= (p.max_nodes || 400)) continue;
          if (scopeBackendIds && !scopeBackendIds.has(node.backendDOMNodeId)) continue;
          const role = node.role?.value || '';
          const properties = Object.fromEntries((node.properties || []).map((v) => [v.name, v.value?.value]));
          if (p.interactive_only && !INTERACTIVE_ROLES.has(role) && !properties.focusable) continue;
          const cleanName = sanitize(node.name?.value || '');
          const cleanValue = p.include_field_values && !/password|secret|token|credential/i.test(cleanName) && !properties.protected
            ? sanitize(node.value?.value || '')
            : undefined;
          if (searchNeedle) {
            const hay = `${role} ${cleanName} ${cleanValue || ''}`.toLowerCase();
            if (!hay.includes(searchNeedle)) continue;
          }
          const uid = `${revision}:${nodes.length + 1}`;
          refs.set(uid, { target: frame.target, contextId: frame.context_id, backendNodeId: node.backendDOMNodeId, frame_id: frame.frame_id });
          let geometry;
          if (p.include_geometry && /button|link|textbox|checkbox|combobox|radio|slider|spinbutton|menuitem|tab|switch/.test(role)) {
            try { geometry = await call(refs.get(uid), function () { const r = this.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }); } catch {}
          }
          nodes.push({
            uid,
            geometry,
            frame_id: frame.frame_id,
            role,
            name: cleanName,
            states: properties,
            ...(cleanValue !== undefined ? { value: cleanValue } : {}),
          });
        }
      } catch (error) { errors.push({ frame_id: frame.frame_id, message: sanitize(error.message) }); }
    }
    references.set(p.tab_id, refs);
    return {
      tab_id: p.tab_id,
      revision,
      nodes,
      frames: list.map(({ target, context_id, ...frame }) => frame),
      errors,
      truncated: nodes.length >= (p.max_nodes || 400),
      text: nodes.map((n) => `[uid=${n.uid} frame=${n.frame_id}] ${n.role}: ${n.name} ${JSON.stringify(n.states)}`).join('\n'),
    };
  }
  async function act(p, check) {
    const following = await followActions();
    const overlayMeta = await getTabOverlay(p.tab_id).catch(() => ({ colorHex: '#ff6a00' }));
    const pointerColor = overlayMeta?.colorHex || '#ff6a00';
    const pointerOptions = { check, steps: following ? 8 : 1, colorHex: pointerColor };
    const move = (dbgApi, tabId, x, y, options = {}) => movePointer(dbgApi, tabId, x, y, {
      ...pointerOptions,
      ...options,
      steps: following ? (options.steps || 8) : (options.buttons ? 6 : 1),
    });
    const allowedActions = [
      'move', 'hover', 'click', 'right_click', 'double_click', 'fill', 'type_text',
      'press_key', 'scroll', 'scroll_into_view', 'clear', 'focus', 'navigate',
      'drag', 'select', 'check', 'uncheck', 'upload', 'tap', 'swipe', 'pinch',
    ];
    if (!allowedActions.includes(p.action)) throw failure('INVALID_ARGUMENT', 'Unsupported action.');
    await prepare(p, following);
    const target = { tabId: p.tab_id };
    const action = p.action;
    if (action === 'navigate') { await api.tabs.update(p.tab_id, { url: webUrl(p.url) }); invalidate(p.tab_id); return { action }; }
    if (action === 'type_text') { await command(target, 'Input.insertText', { text: p.text || '' }); return { action }; }
    if (action === 'press_key') {
      const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, ' ': 32, Home: 36, End: 35, PageUp: 33, PageDown: 34 };
      const modifiers = (p.modifiers || []).reduce((n, m) => n | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[m] || 0), 0);
      const key = p.key === 'Space' ? ' ' : p.key;
      if (!key) throw failure('INVALID_ARGUMENT', 'A key is required.');
      const event = { key, code: key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key.length === 1 && /\d/.test(key) ? `Digit${key}` : key === ' ' ? 'Space' : key,
        windowsVirtualKeyCode: codes[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0), modifiers };
      heldKeys.set(p.tab_id, [event]);
      try {
        await command(target, 'Input.dispatchKeyEvent', { ...event, type: 'keyDown', ...(key.length === 1 && !modifiers ? { text: key, unmodifiedText: key } : {}) });
        await check();
      } finally { await command(target, 'Input.dispatchKeyEvent', { ...event, type: 'keyUp' }); heldKeys.delete(p.tab_id); }
      return { action };
    }
    if (action === 'upload') {
      const ref = await resolve(p); if (!ref) throw failure('INVALID_ARGUMENT', 'Upload requires an element.');
      await command(ref.target, 'DOM.setFileInputFiles', { backendNodeId: ref.backendNodeId, files: p.files });
      return { action, files_count: p.files.length };
    }
    if (action === 'scroll_into_view') {
      const ref = await resolve(p); if (!ref) throw failure('INVALID_ARGUMENT', 'scroll_into_view requires uid or selector.');
      await command(ref.target, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: ref.backendNodeId });
      return { action };
    }
    if (action === 'focus') {
      const ref = await resolve(p); if (!ref) throw failure('INVALID_ARGUMENT', 'focus requires uid or selector.');
      await call(ref, function () { this.focus(); return true; });
      return { action };
    }
    if (action === 'clear') {
      const ref = await resolve(p); if (!ref) throw failure('INVALID_ARGUMENT', 'clear requires uid or selector.');
      await call(ref, function () {
        if ('value' in this) {
          this.focus();
          this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (this.isContentEditable) {
          this.focus();
          this.textContent = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
        } else throw new Error('Target is not editable.');
      });
      return { action };
    }

    const ref = await resolve(p);
    const position = action === 'scroll' && !ref && p.x === undefined ? { x: 300, y: 300 } : await point(p, ref);
    if (action === 'move' || action === 'hover') return { action, visible_marker: await move(api.debugger, p.tab_id, position.x, position.y, { check }) };
    if (action === 'scroll') {
      await move(api.debugger, p.tab_id, position.x, position.y, { check });
      await command(target, 'Input.dispatchMouseEvent', { type: 'mouseWheel', ...position, deltaX: p.delta_x || 0, deltaY: p.delta_y || 0 });
      return { action };
    }
    if (action === 'drag') {
      const destination = p.to_uid || p.to_selector ? await point(p, await resolve({ ...p, uid: p.to_uid, selector: p.to_selector })) : { x: p.to_x, y: p.to_y };
      if (!Number.isFinite(destination.x) || !Number.isFinite(destination.y)) throw failure('INVALID_ARGUMENT', 'Drag requires a destination.');
      dragData.delete(p.tab_id);
      await command(target, 'Input.setInterceptDrags', { enabled: true });
      await move(api.debugger, p.tab_id, position.x, position.y, { check });
      await command(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...position, button: 'left', buttons: 1, clickCount: 1 });
      try {
        await move(api.debugger, p.tab_id, destination.x, destination.y, { check, buttons: 1, steps: 20 });
        const data = dragData.get(p.tab_id);
        if (data) {
          await command(target, 'Input.dispatchDragEvent', { type: 'dragEnter', ...destination, data });
          await command(target, 'Input.dispatchDragEvent', { type: 'dragOver', ...destination, data });
          await check();
          await command(target, 'Input.dispatchDragEvent', { type: 'drop', ...destination, data });
        }
      } finally {
        await command(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...destination, button: 'left', buttons: 0, clickCount: 1 });
        await command(target, 'Input.setInterceptDrags', { enabled: false });
        dragData.delete(p.tab_id);
      }
      return { action, visible_marker: true };
    }
    if (action === 'tap' || action === 'swipe' || action === 'pinch') {
      await move(api.debugger, p.tab_id, position.x, position.y, { check });
      if (action === 'pinch') await command(target, 'Input.synthesizePinchGesture', { ...position, scaleFactor: p.scale || 1.5, gestureSourceType: 'touch' });
      else {
        await command(target, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...position, id: 1 }] });
        try {
          if (action === 'swipe') for (let i = 1; i <= 12; i++) {
            await check();
            const at = { x: position.x + ((p.to_x ?? position.x) - position.x) * i / 12, y: position.y + ((p.to_y ?? position.y) - position.y) * i / 12 };
            await move(api.debugger, p.tab_id, at.x, at.y, { check, steps: 1 });
            await command(target, 'Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...at, id: 1 }] });
          }
        } finally { await command(target, 'Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
      }
      return { action };
    }
    if (action === 'check' || action === 'uncheck') {
      if (!ref) throw failure('INVALID_ARGUMENT', 'Checkbox requires an element.');
      if (await call(ref, function () { return this.checked; }) === (action === 'check')) return { action, unchanged: true };
    }
    if (action !== 'select') await clickAt(api.debugger, p.tab_id, position.x, position.y, 80, { ...pointerOptions, button: action === 'right_click' ? 'right' : 'left', clickCount: action === 'double_click' ? 2 : 1 });
    if (action === 'fill') {
      if (!ref) throw failure('INVALID_ARGUMENT', 'Fill requires an element.');
      await call(ref, function (sensitive) {
        if (!(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) && !this.isContentEditable) throw new Error('Target is not editable.');
        if (sensitive) this.setAttribute('data-ai-sensitive', 'true');
        this.focus(); this.select?.();
      }, [Boolean(p.sensitive)]);
      await command(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await command(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
      await command(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await command(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await command(target, 'Input.insertText', { text: p.text || '' });
    } else if (action === 'select') {
      if (!ref) throw failure('INVALID_ARGUMENT', 'Select requires an element.');
      const matched = await call(ref, function (wanted) {
        if (!(this instanceof HTMLSelectElement)) throw new Error('Element is not a select.');
        const normalized = wanted.map((w) => String(w ?? '').trim());
        const lower = normalized.map((w) => w.toLowerCase());
        let count = 0;
        for (const option of this.options) {
          const text = (option.textContent || '').trim();
          const hit = normalized.includes(option.value) || normalized.includes(text) || lower.includes(text.toLowerCase());
          option.selected = hit;
          if (hit) count++;
        }
        if (count === 0) throw new Error(`No option matched: ${normalized.join(', ')}`);
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return count;
      }, [p.values || [p.text]]);
      return { action, selected_count: matched };
    }
    return { action, visible_marker: true };
  }
  async function condition(p) {
    if (p.condition === 'url') return { passed: (await api.tabs.get(p.tab_id)).url.includes(p.text ?? p.expected ?? '') };
    if (p.condition === 'network') {
      const entries = (await diagnostics('network', p)).requests;
      return { passed: entries.some((e) => (!p.text || e.url.includes(p.text)) && (p.status === undefined || e.status === p.status)) };
    }
    if (p.condition === 'network_idle') {
      const inflight = inflightRequests.get(p.tab_id)?.size || 0;
      const lastAt = lastNetworkActivity.get(p.tab_id) || 0;
      const idleMs = Math.max(100, Math.min(10000, Number(p.idle_ms) || 500));
      return { passed: inflight === 0 && (Date.now() - lastAt >= idleMs), inflight };
    }
    if (p.condition === 'console_clean') {
      const entries = (await diagnostics('console', { ...p, level: 'error', limit: 20 })).entries;
      return { passed: entries.length === 0, error_count: entries.length, errors: entries.slice(0, 5) };
    }
    if (p.condition === 'javascript') { const result = await evaluate(p); return { passed: Boolean(result.value), actual: result.value }; }
    if (p.condition === 'text' || !p.condition) {
      const result = await evaluate({ ...p, expression: 'document.body?.innerText || ""' });
      return { passed: String(result.value || '').includes(p.text ?? p.expected ?? '') };
    }
    if (p.condition === 'count') {
      const result = await evaluate({ ...p, expression: `document.querySelectorAll(${JSON.stringify(p.selector)}).length` });
      return { passed: result.value === p.expected, actual: result.value };
    }
    let ref;
    try { ref = await resolve(p); }
    catch (error) { if (error.code === 'ELEMENT_NOT_FOUND' && p.condition === 'hidden') return { passed: true }; throw error; }
    if (!ref) throw failure('INVALID_ARGUMENT', 'Element condition requires uid or selector.');
    const actual = await call(ref, function (kind) {
      if (kind === 'checked') return Boolean(this.checked);
      if (kind === 'value') return this.value;
      const r = this.getBoundingClientRect(); return Boolean(r.width && r.height && getComputedStyle(this).visibility !== 'hidden' && getComputedStyle(this).display !== 'none');
    }, [p.condition]);
    return { passed: p.condition === 'hidden' ? !actual : p.condition === 'value' || p.condition === 'checked' ? actual === p.expected : Boolean(actual), actual };
  }
  async function wait(p, check) {
    await prepare(p);
    const start = Date.now();
    let last;
    while (Date.now() - start < (p.timeout_ms || 5000)) {
      await check();
      try { last = await condition(p); if (last.passed) return { ...last, found: true }; }
      catch (error) { if (!['ELEMENT_NOT_FOUND', 'STALE_TARGET'].includes(error.code)) throw error; }
      await sleep(100);
    }
    throw failure('TIMEOUT', `Condition ${p.condition || 'text'} did not become true within ${p.timeout_ms || 5000}ms.`);
  }
  async function screenshot(p) {
    await prepare(p);
    const list = await frames(p.tab_id);
    const maskId = `ai-mask-${Date.now()}`;
    const tab = await api.tabs.get(p.tab_id);
    const previousMetrics = deviceMetrics.get(p.tab_id);
    const refreshSurface = !tab.active;
    try {
      if (refreshSurface) {
        const layout = await command({ tabId: p.tab_id }, 'Page.getLayoutMetrics');
        await command({ tabId: p.tab_id }, 'Emulation.setDeviceMetricsOverride', previousMetrics || {
          width: Math.round(layout.cssLayoutViewport.clientWidth), height: Math.round(layout.cssLayoutViewport.clientHeight), deviceScaleFactor: 0, mobile: false,
        });
      }
      for (const frame of list) await evaluate({ tab_id: p.tab_id, frame_id: frame.frame_id, expression: `(${function (id, hidePointer, hideOverlay) {
        const root = document.createElement('div'); root.id = id; root.setAttribute('aria-hidden', 'true');
        const collect = (node) => {
          for (const el of node.querySelectorAll('input[type=password],input[name*=token i],input[name*=secret i],[data-ai-sensitive]')) {
            const r = el.getBoundingClientRect(); const cover = document.createElement('div');
            Object.assign(cover.style, { position: 'absolute', left: (r.left + scrollX) + 'px', top: (r.top + scrollY) + 'px', width: r.width + 'px', height: r.height + 'px', background: '#333', zIndex: '2147483647', pointerEvents: 'none' }); root.appendChild(cover);
          }
          for (const el of node.querySelectorAll('*')) if (el.shadowRoot) collect(el.shadowRoot);
        }; collect(document);
        const css = [];
        if (hidePointer) css.push('[data-glint-pointer]{visibility:hidden!important}');
        if (hideOverlay) css.push('[data-glint-glow]{visibility:hidden!important}');
        if (css.length) { const style = document.createElement('style'); style.textContent = css.join(''); root.appendChild(style); }
        document.documentElement.appendChild(root);
      }.toString()})(${JSON.stringify(maskId)},${p.hide_pointer !== false},${p.hide_overlay !== false})` });
      const options = { format: 'png', captureBeyondViewport: refreshSurface || Boolean(p.full_page), fromSurface: true };
      if (p.clip) options.clip = { ...p.clip, scale: 1 };
      else if (p.full_page) { const metrics = await command({ tabId: p.tab_id }, 'Page.getLayoutMetrics'); options.clip = { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height, scale: 1 }; }
      else if (refreshSurface) {
        const { cssVisualViewport: view } = await command({ tabId: p.tab_id }, 'Page.getLayoutMetrics');
        options.clip = { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale: 1 };
      }
      const image = await command({ tabId: p.tab_id }, 'Page.captureScreenshot', options);
      return { tab_id: p.tab_id, url: sanitize((await api.tabs.get(p.tab_id)).url), data: image.data, mime_type: 'image/png' };
    } finally {
      for (const frame of list) await evaluate({ tab_id: p.tab_id, frame_id: frame.frame_id, expression: `document.getElementById(${JSON.stringify(maskId)})?.remove()` }).catch(() => {});
      if (refreshSurface && !previousMetrics) await command({ tabId: p.tab_id }, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
  }
  async function extract(p) {
    await prepare(p);
    const mode = p.mode || 'text';
    const maxItems = Math.max(1, Math.min(500, Number(p.max_items) || 200));
    const response = await evaluate({
      tab_id: p.tab_id,
      frame_id: p.frame_id,
      expression: `(${function (selector, mode, maxItems) {
        function find(root, sel) {
          const own = root.querySelector(sel); if (own) return own;
          for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const f = find(el.shadowRoot, sel); if (f) return f; }
          return null;
        }
        const rootEl = selector ? find(document, selector) : document.body;
        if (!rootEl) return { found: false };
        if (mode === 'text') return { found: true, text: (rootEl.innerText || rootEl.textContent || '').slice(0, 120000) };
        if (mode === 'html') return { found: true, html: (rootEl.outerHTML || '').slice(0, 120000) };
        if (mode === 'links') {
          const links = [...rootEl.querySelectorAll('a[href]')].slice(0, maxItems).map((a) => ({
            text: (a.innerText || a.textContent || '').trim(),
            href: a.href,
          }));
          return { found: true, count: links.length, links };
        }
        if (mode === 'table') {
          const table = rootEl.tagName === 'TABLE' ? rootEl : rootEl.querySelector('table');
          if (!table) return { found: false, reason: 'No table found.' };
          const headers = [...table.querySelectorAll('thead th, tr:first-child th')].map((th) => (th.innerText || th.textContent || '').trim());
          const bodyRows = [...table.querySelectorAll('tbody tr')].length
            ? [...table.querySelectorAll('tbody tr')]
            : [...table.querySelectorAll('tr')].slice(headers.length ? 1 : 0);
          const rows = bodyRows.slice(0, maxItems).map((tr) => [...tr.querySelectorAll('td, th')].map((cell) => (cell.innerText || cell.textContent || '').trim()));
          return { found: true, headers, row_count: rows.length, rows };
        }
        if (mode === 'form_values') {
          const fields = [...rootEl.querySelectorAll('input, select, textarea')].slice(0, maxItems).map((el) => {
            const type = (el.type || el.tagName).toLowerCase();
            const isSecret = type === 'password' || /token|secret|password|passwd/i.test(el.name || el.id || '') || el.hasAttribute('data-ai-sensitive');
            const label = (el.labels?.[0]?.innerText || el.getAttribute('aria-label') || el.placeholder || '').trim();
            return {
              tag: el.tagName.toLowerCase(),
              type,
              id: el.id || null,
              name: el.name || null,
              label,
              value: isSecret ? '[redacted]' : (type === 'checkbox' || type === 'radio' ? Boolean(el.checked) : el.value),
              disabled: Boolean(el.disabled),
            };
          });
          return { found: true, count: fields.length, fields };
        }
        return { found: false, reason: 'Unsupported mode' };
      }.toString()})(${JSON.stringify(p.selector || null)},${JSON.stringify(mode)},${maxItems})`,
    });
    return response?.value ?? { found: false };
  }
  async function storage(p) {
    const tab = await prepare(p);
    const kind = p.kind || 'local';
    const action = p.action || 'get';
    if (kind === 'cookies') {
      if (!api.cookies) throw failure('UNSUPPORTED', 'Cookies API unavailable.');
      const url = tab.url;
      if (action === 'get') {
        const list = await api.cookies.getAll({ url });
        return { kind, count: list.length, items: list.filter((c) => !p.key || c.name === p.key).map((c) => ({ name: c.name, value: /token|secret|auth|session|pass/i.test(c.name) ? '[redacted]' : c.value, domain: c.domain, path: c.path, httpOnly: c.httpOnly, secure: c.secure })) };
      }
      if (action === 'set') {
        if (!p.key) throw failure('INVALID_ARGUMENT', 'Cookie key required.');
        await api.cookies.set({ url, name: p.key, value: String(p.value ?? '') });
        return { kind, action, key: p.key };
      }
      if (action === 'remove') {
        if (!p.key) throw failure('INVALID_ARGUMENT', 'Cookie key required.');
        await api.cookies.remove({ url, name: p.key });
        return { kind, action, key: p.key };
      }
      if (action === 'clear') {
        const list = await api.cookies.getAll({ url });
        for (const c of list) await api.cookies.remove({ url, name: c.name }).catch(() => {});
        return { kind, action, removed: list.length };
      }
    }
    const storeProp = kind === 'session' ? 'sessionStorage' : 'localStorage';
    const res = await evaluate({
      tab_id: p.tab_id,
      expression: `(${function (storeProp, action, key, value) {
        const store = window[storeProp];
        const redact = (k, v) => /token|secret|auth|password|passwd|session/i.test(k) ? '[redacted]' : v;
        if (action === 'get') {
          if (key) return { key, value: redact(key, store.getItem(key)) };
          const entries = {};
          for (let i = 0; i < store.length; i++) { const k = store.key(i); entries[k] = redact(k, store.getItem(k)); }
          return { count: store.length, items: entries };
        }
        if (action === 'set') { store.setItem(key, value ?? ''); return { ok: true, key }; }
        if (action === 'remove') { store.removeItem(key); return { ok: true, key }; }
        if (action === 'clear') { store.clear(); return { ok: true }; }
        throw new Error('Unsupported storage action');
      }.toString()})(${JSON.stringify(storeProp)},${JSON.stringify(action)},${JSON.stringify(p.key || null)},${JSON.stringify(p.value ?? null)})`,
    });
    return { kind, ...res?.value };
  }
  async function emulate(p) {
    await prepare(p); changedTabs.add(p.tab_id);
    const target = { tabId: p.tab_id };
    if (p.viewport) {
      const metrics = { ...p.viewport, deviceScaleFactor: p.viewport.deviceScaleFactor || 1, mobile: Boolean(p.mobile) };
      await command(target, 'Emulation.setDeviceMetricsOverride', metrics); deviceMetrics.set(p.tab_id, metrics);
    }
    if (p.touch !== undefined) await command(target, 'Emulation.setTouchEmulationEnabled', { enabled: p.touch });
    if (p.geolocation) await command(target, 'Emulation.setGeolocationOverride', { accuracy: 1, ...p.geolocation });
    if (p.timezone) await command(target, 'Emulation.setTimezoneOverride', { timezoneId: p.timezone });
    if (p.color_scheme) await command(target, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: p.color_scheme }] });
    if (p.offline !== undefined || p.latency !== undefined) await command(target, 'Network.emulateNetworkConditions', { offline: p.offline || false, latency: p.latency || 0, downloadThroughput: p.download_throughput ?? -1, uploadThroughput: p.upload_throughput ?? -1 });
    return { applied: true };
  }
  async function dispatch(method, p = {}, check = checkpoint, meta = {}) {
    switch (method) {
      case 'batch': {
        const started = Date.now();
        const checkBatch = async () => {
          await check();
          if (Date.now() - started >= (p.timeout_ms || 30000)) throw failure('TIMEOUT', 'Batch deadline reached; completed steps were not retried.');
        };
        preparedBatch = new Map();
        try {
          const result = await runBatch(p.steps, (step) => {
            const { type, ...args } = step;
            return dispatch(type === 'wait' ? 'wait_for' : type, { ...args, tab_id: p.tab_id, allow_existing: p.allow_existing }, checkBatch, meta);
          }, checkBatch);
          if (result.passed && p.final_snapshot) result.snapshot = await snapshot({ ...p, max_nodes: 200, include_geometry: false });
          return result;
        } finally { preparedBatch = null; }
      }
      case 'snapshot': return snapshot(p);
      case 'act': return act(p, check);
      case 'screenshot': return screenshot(p);
      case 'wait_for': return wait(p, check);
      case 'extract': return extract(p);
      case 'storage': return storage(p);
      case 'evaluate': {
        await prepare(p);
        const result = await evaluate(p);
        const serialized = JSON.stringify(result);
        return serialized.length > 200000 ? { truncated: true, preview: serialized.slice(0, 200000), total_length: serialized.length } : { result };
      }
      case 'assert': await prepare(p); return condition(p);
      case 'emulate': return emulate(p);
      case 'cdp': {
        await prepare(p);
        if (!/^(Accessibility|Animation|Audits|CSS|DOM|DOMDebugger|DOMSnapshot|Debugger|Emulation|Fetch|IO|Input|Inspector|Log|Network|Overlay|Page|Performance|Profiler|Runtime|Storage|Target)\.[A-Za-z]+$/.test(p.method)) throw failure('UNSUPPORTED', 'CDP domain is unavailable through this bridge.');
        if (p.method.startsWith('Target.')) throw failure('UNSUPPORTED', 'Use managed tab tools; target routing is owned by the bridge.');
        const { target } = await frameContext(p); changedTabs.add(p.tab_id);
        const result = await command(target, p.method, p.params || {});
        if (p.method === 'Emulation.setDeviceMetricsOverride') deviceMetrics.set(p.tab_id, p.params);
        if (p.method === 'Emulation.clearDeviceMetricsOverride') deviceMetrics.delete(p.tab_id);
        return result;
      }
      case 'tab': {
        if (p.action === 'close_group') return tabLifecycle.closeGroup?.(p.group || 'AI') ?? { closed: 0 };
        if (p.action === 'close_mine') return tabLifecycle.closeMine?.(meta.client_id) ?? { closed: 0 };
        if (p.action === 'keep_open') return tabLifecycle.setKeepOpen?.(p.tab_id, p.keep_open !== false) ?? { tab_id: p.tab_id, keep_open: true };
        if (p.action === 'adopt') { await adopt(p.tab_id, meta.client_id, p.group); return { adopted: true }; }
        const tab = await prepare(p, p.action === 'activate');
        if (p.action === 'close') await api.tabs.remove(tab.id);
        if (p.action === 'reload') await api.tabs.reload(tab.id);
        if (p.action === 'back') await api.tabs.goBack(tab.id);
        if (p.action === 'forward') await api.tabs.goForward(tab.id);
        if (p.action !== 'activate') invalidate(tab.id);
        return { tab_id: tab.id, action: p.action };
      }
      case 'dialog': await requireTab(p.tab_id); await command({ tabId: p.tab_id }, 'Page.handleJavaScriptDialog', { accept: p.accept, promptText: p.text }); return { handled: true };
      case 'downloads': return { downloads: [...downloads.values()].filter((d) => p.download_id === undefined || d.id === p.download_id) };
      case 'network_body': {
        await prepare(p);
        const target = { tabId: p.tab_id };
        if (p.session_id) {
          if (!sessions.has(`${p.tab_id}:${p.session_id}`)) throw failure('STALE_TARGET', 'Unknown frame session.');
          target.sessionId = p.session_id;
        }
        const body = await command(target, 'Network.getResponseBody', { requestId: p.request_id });
        const offset = p.offset || 0; const limit = p.max_chars || 64000;
        return { ...body, body: body.body.slice(offset, offset + limit), offset, total_length: body.body.length, truncated: body.body.length > offset + limit };
      }
      case 'network_mock':
        await prepare(p); changedTabs.add(p.tab_id); rules.set(p.tab_id, p.rules || []);
        for (const target of allTargets(p.tab_id)) {
          if (p.rules?.length) await command(target, 'Fetch.enable', { patterns: p.rules.map((rule) => ({ urlPattern: rule.url_pattern, requestStage: 'Request' })) });
          else await command(target, 'Fetch.disable');
        }
        return { rules_count: p.rules?.length || 0 };
      case 'cleanup': return cleanup();
      default: throw failure('UNSUPPORTED', `Unsupported method ${method}`);
    }
  }
  api.debugger.onEvent.addListener((source, method, p) => {
    if (method === 'Network.requestWillBeSent') {
      if (!inflightRequests.has(source.tabId)) inflightRequests.set(source.tabId, new Set());
      inflightRequests.get(source.tabId).add(p.requestId);
      lastNetworkActivity.set(source.tabId, Date.now());
    }
    if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      inflightRequests.get(source.tabId)?.delete(p.requestId);
      lastNetworkActivity.set(source.tabId, Date.now());
    }
    if (method === 'Input.dragIntercepted') dragData.set(source.tabId, p.data);
    if (method === 'Runtime.executionContextCreated' && p.context.auxData?.isDefault) {
      const key = sessionKey(source); if (!contexts.has(key)) contexts.set(key, new Map());
      contexts.get(key).set(p.context.auxData.frameId, p.context.id);
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const values = contexts.get(sessionKey(source));
      for (const [frame, id] of values || []) if (id === p.executionContextId) values.delete(frame);
    }
    if (method === 'Page.downloadWillBegin') pendingDownloadUrls.set(p.url, Date.now());
    if (method === 'Runtime.executionContextsCleared') { contexts.delete(sessionKey(source)); invalidate(source.tabId); }
    if (method === 'Page.frameNavigated') invalidate(source.tabId);
    if (method === 'Target.attachedToTarget') {
      const target = { tabId: source.tabId, sessionId: p.sessionId };
      sessions.set(sessionKey(target), { target });
      Promise.all(['Page.enable', 'Runtime.enable', 'DOM.enable', 'Network.enable'].map((m) => command(target, m))).catch(() => {});
      if (rules.get(source.tabId)?.length) command(target, 'Fetch.enable', { patterns: rules.get(source.tabId).map((r) => ({ urlPattern: r.url_pattern, requestStage: 'Request' })) }).catch(() => {});
      command(target, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') { sessions.delete(`${source.tabId}:${p.sessionId}`); contexts.delete(`${source.tabId}:${p.sessionId}`); invalidate(source.tabId); }
    if (method === 'Page.javascriptDialogOpening') dialogs.set(source.tabId, { type: p.type, message: sanitize(p.message) });
    if (method === 'Page.javascriptDialogClosed') dialogs.delete(source.tabId);
    if (method === 'Fetch.requestPaused') {
      const rule = (rules.get(source.tabId) || []).find((r) => new RegExp('^' + r.url_pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(p.request.url));
      (async () => {
        if (rule?.delay_ms) await sleep(rule.delay_ms);
        if (rule?.fail) await command(source, 'Fetch.failRequest', { requestId: p.requestId, errorReason: rule.fail });
        else if (rule) await command(source, 'Fetch.fulfillRequest', { requestId: p.requestId, responseCode: rule.status || 200, responseHeaders: Object.entries(rule.headers || { 'Content-Type': 'application/json' }).map(([name, value]) => ({ name, value })), body: btoa(Array.from(new TextEncoder().encode(rule.body || ''), (b) => String.fromCharCode(b)).join('')) });
        else await command(source, 'Fetch.continueRequest', { requestId: p.requestId });
      })().catch(() => command(source, 'Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}));
    }
  });
  api.debugger.onDetach.addListener(({ tabId }) => {
    invalidate(tabId);
    inflightRequests.delete(tabId);
    for (const key of contexts.keys()) if (key.startsWith(`${tabId}:`)) contexts.delete(key);
    for (const key of sessions.keys()) if (key.startsWith(`${tabId}:`)) sessions.delete(key);
  });
  api.tabs.onRemoved.addListener((tabId) => {
    invalidate(tabId);
    changedTabs.delete(tabId);
    rules.delete(tabId);
    inflightRequests.delete(tabId);
    lastNetworkActivity.delete(tabId);
  });
  api.downloads.onCreated.addListener(async (item) => {
    await sleep(150);
    const timestamp = pendingDownloadUrls.get(item.url) || pendingDownloadUrls.get(item.finalUrl);
    if (!timestamp || Date.now() - timestamp > 10000) return;
    pendingDownloadUrls.delete(item.url); pendingDownloadUrls.delete(item.finalUrl);
    const [latest] = await api.downloads.search({ id: item.id });
    downloads.set(item.id, { id: item.id, filename: sanitize(latest?.filename || item.filename), url: sanitize(item.url), state: latest?.state || item.state, error: latest?.error });
    if (downloads.size > 100) downloads.delete(downloads.keys().next().value);
    for (const [url, at] of pendingDownloadUrls) if (Date.now() - at > 10000) pendingDownloadUrls.delete(url);
  });
  api.downloads.onChanged.addListener((delta) => { if (downloads.has(delta.id)) Object.assign(downloads.get(delta.id), { ...(delta.state ? { state: delta.state.current } : {}), ...(delta.error ? { error: delta.error.current } : {}) }); });
  return { dispatch, queue, control, status, cleanup, invalidate, dialogs };
}

export function webUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw failure('UNSUPPORTED_URL', 'Only HTTP and HTTPS navigation is supported.');
  return url.href;
}
