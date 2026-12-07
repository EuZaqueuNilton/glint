import {
  GROUP_COLOR_HEX,
  ensureTabGroup,
  findTabGroupByTitle,
  groupColorForTitle,
} from './grouping.js';
import { createController, failure } from './controller.js';
import { setActivityOverlay } from './pointer.js';

const BRIDGE_URL = 'ws://127.0.0.1:47651/bridge';
const OWNED_TABS_KEY = 'braveDebuggerOwnedTabIds';
const TAB_REGISTRY_KEY = 'braveDebuggerTabRegistry';
const GROUP_STATE_KEY = 'braveDebuggerTabGroup';
const NATIVE_HOST_NAME = 'com.glint.mcp';
const LEGACY_NATIVE_HOST_NAME = 'com.bravedebugger.mcp';
const DEFAULT_GROUP_TITLE = 'AI';
const MAX_CAPTURE_ITEMS = 150;

let bridgeSocket = null;
let bridgeConnecting = false;
let reconnectTimer = null;
let reconnectDelay = 1000;
let tabRegistry = null;
let registryLoading = null;
let paired = false;
let pairingError = null;
const attachedTabIds = new Set();
const consoleBuffers = new Map();
const networkBuffers = new Map();

function socketIsOpen() {
  return paired && bridgeSocket?.readyState === WebSocket.OPEN;
}

function safePageUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|auth|password|passwd|session|credential|api[_-]?key|code/i.test(key)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    url.hash = ''; url.username = ''; url.password = '';
    return url.href;
  } catch {
    return null;
  }
}

function navigationUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are supported.');
  }
  return url.href;
}

function redactText(value) {
  return String(value ?? '')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/((?:token|secret|password|passwd|authorization|api[_-]?key)\s*[:=]\s*)[^&\s,;]+/gi, '$1[redacted]')
    .slice(0, 2000);
}

async function loadTabRegistry() {
  if (!registryLoading) {
    registryLoading = (async () => {
      const stored = await chrome.storage.session.get([TAB_REGISTRY_KEY, OWNED_TABS_KEY]);
      const liveTabs = await chrome.tabs.query({});
      const liveIds = new Set(liveTabs.map((tab) => tab.id));
      const map = new Map();

      const rawRegistry = stored[TAB_REGISTRY_KEY];
      if (rawRegistry && typeof rawRegistry === 'object') {
        for (const [rawId, meta] of Object.entries(rawRegistry)) {
          const tabId = Number(rawId);
          if (liveIds.has(tabId) && meta && typeof meta === 'object') {
            map.set(tabId, {
              ownerClientId: meta.ownerClientId || null,
              groupTitle: meta.groupTitle || DEFAULT_GROUP_TITLE,
              groupColor: meta.groupColor || groupColorForTitle(meta.groupTitle || DEFAULT_GROUP_TITLE),
              keepOpen: Boolean(meta.keepOpen),
              createdAt: meta.createdAt || Date.now(),
            });
          }
        }
      }

      const legacyIds = Array.isArray(stored[OWNED_TABS_KEY]) ? stored[OWNED_TABS_KEY] : [];
      for (const rawId of legacyIds) {
        const tabId = Number(rawId);
        if (liveIds.has(tabId) && !map.has(tabId)) {
          map.set(tabId, {
            ownerClientId: null,
            groupTitle: DEFAULT_GROUP_TITLE,
            groupColor: 'blue',
            keepOpen: false,
            createdAt: Date.now(),
          });
        }
      }

      tabRegistry = map;
      return tabRegistry;
    })().catch((error) => {
      registryLoading = null;
      throw error;
    });
  }
  return registryLoading;
}

async function saveTabRegistry() {
  const reg = await loadTabRegistry();
  const obj = {};
  for (const [tabId, meta] of reg.entries()) obj[String(tabId)] = meta;
  await chrome.storage.session.set({
    [TAB_REGISTRY_KEY]: obj,
    [OWNED_TABS_KEY]: [...reg.keys()],
  });
}

function groupStorageKey(title) {
  return `${GROUP_STATE_KEY}:${title}`;
}

async function ensureNativePairingToken() {
  const stored = await chrome.storage.local.get('pairingToken');
  if (typeof stored.pairingToken === 'string' && stored.pairingToken.length >= 16) {
    return stored.pairingToken;
  }
  if (typeof chrome.runtime?.sendNativeMessage !== 'function') return '';
  for (const hostName of [NATIVE_HOST_NAME, LEGACY_NATIVE_HOST_NAME]) {
    try {
      const response = await chrome.runtime.sendNativeMessage(hostName, { action: 'get_token' });
      const token = typeof response?.token === 'string' ? response.token.trim() : '';
      if (token.length >= 16) {
        await chrome.storage.local.set({ pairingToken: token });
        return token;
      }
    } catch {
      // Try next host or fall back to manual popup pairing.
    }
  }
  return '';
}

function scheduleReconnect(delay = reconnectDelay) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
  reconnectDelay = Math.min(Math.max(delay * 1.7, 1000), 30000);
}

function connectBridge() {
  if (bridgeConnecting || bridgeSocket?.readyState === WebSocket.OPEN) return;
  bridgeConnecting = true;
  try {
    const socket = new WebSocket(BRIDGE_URL);
    bridgeSocket = socket;
    socket.addEventListener('open', async () => {
      const pairingToken = await ensureNativePairingToken();
      if (bridgeSocket !== socket || socket.readyState !== WebSocket.OPEN) return;
      bridgeConnecting = false;
      reconnectDelay = 1000;
      socket.send(JSON.stringify({
        type: 'hello', token: pairingToken,
        version: chrome.runtime.getManifest().version,
        userAgent: navigator.userAgent,
      }));
      socket.heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'heartbeat' }));
      }, 20000);
    });
    socket.addEventListener('message', async (event) => {
      if (bridgeSocket !== socket) return;
      let request;
      try {
        request = JSON.parse(event.data);
      } catch {
        return;
      }
      if (request.type === 'hello_ack') { paired = true; pairingError = null; return; }
      if (request.type !== 'request' || typeof request.requestId !== 'string') return;
      try {
        const params = request.params || {};
        const meta = { client_id: request.client_id || null };
        const result = request.method === 'control' ? await controller.control(params.action) :
          request.method === 'client_disconnected' ? await handleClientDisconnected(params.client_id || meta.client_id) :
          ['status', 'tabs', 'downloads', 'dialog'].includes(request.method) ? await handleBrowserRequest(request.method, params, undefined, meta) :
          await controller.queue(request.method, params, (check) => handleBrowserRequest(request.method, params, check, meta));
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'response', requestId: request.requestId, result }));
        }
      } catch (error) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'response', requestId: request.requestId, error: { code: error.code || 'BROWSER_ERROR', message: redactText(error.message) } }));
        }
      }
    });
    socket.addEventListener('close', (event) => {
      clearInterval(socket.heartbeat);
      if (bridgeSocket !== socket) return;
      const wasPaired = paired; paired = false;
      pairingError = event.code === 1008 ? 'Pareamento necessário: execute glint setup ou informe o token local.' : event.code === 1013 ? 'Outro navegador já está conectado.' : null;
      if (wasPaired) controller.control('stop').catch(() => {});
      bridgeConnecting = false;
      clearInterval(socket.heartbeat);
      if (bridgeSocket === socket) bridgeSocket = null;
      scheduleReconnect();
    });
    socket.addEventListener('error', () => {
      if (bridgeSocket !== socket) return;
      bridgeConnecting = false;
      if (bridgeSocket === socket) bridgeSocket = null;
      try { socket.close(); } catch {}
      scheduleReconnect();
    });
  } catch {
    bridgeConnecting = false;
    scheduleReconnect();
  }
}

function reconnectNow() {
  const previous = bridgeSocket;
  bridgeSocket = null; paired = false; bridgeConnecting = false;
  clearTimeout(reconnectTimer);
  if (previous) { clearInterval(previous.heartbeat); previous.close(); }
  connectBridge();
}

function safeHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, /cookie|authorization|token|secret|api.?key/i.test(key) ? '[redacted]' : redactText(value)]));
}

function addBounded(map, tabId, item, key = undefined) {
  const items = map.get(tabId) ?? [];
  if (key !== undefined) {
    const index = items.findIndex((entry) => entry.requestId === key);
    if (index >= 0) items[index] = { ...items[index], ...item };
    else items.push(item);
  } else {
    items.push(item);
  }
  if (items.length > MAX_CAPTURE_ITEMS) items.splice(0, items.length - MAX_CAPTURE_ITEMS);
  map.set(tabId, items);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId)) return;
  if (method === 'Runtime.consoleAPICalled') {
    const args = (params.args || []).map((item) => item.value ?? item.description ?? item.type ?? '').join(' ');
    addBounded(consoleBuffers, tabId, {
      level: params.type || 'log',
      text: redactText(args),
      timestamp: params.timestamp || Date.now(),
    });
  } else if (method === 'Runtime.exceptionThrown') {
    addBounded(consoleBuffers, tabId, {
      level: 'error',
      text: redactText(params.exceptionDetails?.text || params.exceptionDetails?.exception?.description || 'JavaScript exception'),
      timestamp: params.timestamp || Date.now(),
    });
  } else if (method === 'Network.requestWillBeSent') {
    addBounded(networkBuffers, tabId, {
      requestId: params.requestId,
      url: safePageUrl(params.request?.url) || '[non-web URL] ',
      method: params.request?.method || 'GET',
      resourceType: params.type || null,
      session_id: source.sessionId,
      request_headers: safeHeaders(params.request?.headers),
      status: null,
      error: null,
      timestamp: params.timestamp || null,
    }, params.requestId);
  } else if (method === 'Network.responseReceived') {
    addBounded(networkBuffers, tabId, {
      requestId: params.requestId,
      url: safePageUrl(params.response?.url) || '[non-web URL]',
      status: params.response?.status ?? null,
      mimeType: params.response?.mimeType || null,
      response_headers: safeHeaders(params.response?.headers),
      fromDiskCache: Boolean(params.response?.fromDiskCache),
    }, params.requestId);
  } else if (method === 'Network.loadingFailed') {
    addBounded(networkBuffers, tabId, {
      requestId: params.requestId,
      error: redactText(params.errorText || 'Network request failed'),
      canceled: Boolean(params.canceled),
    }, params.requestId);
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (Number.isInteger(source.tabId)) attachedTabIds.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const reg = await loadTabRegistry();
  reg.delete(tabId);
  await saveTabRegistry();
  attachedTabIds.delete(tabId);
  consoleBuffers.delete(tabId);
  networkBuffers.delete(tabId);
});

async function requireTab(tabId, allowExisting = false) {
  if (!Number.isInteger(tabId)) throw new Error('tab_id must be an integer.');
  const tab = await chrome.tabs.get(tabId);
  const url = safePageUrl(tab.url);
  if (!url) throw new Error('Only HTTP and HTTPS tabs are supported.');
  const reg = await loadTabRegistry();
  const meta = reg.get(tabId);
  const isOwned = Boolean(meta);
  if (isOwned) {
    await ensureTabGroup({
      api: chrome,
      tabId,
      windowId: tab.windowId,
      storageKey: groupStorageKey(meta.groupTitle),
      title: meta.groupTitle,
      color: meta.groupColor,
    });
  }
  if (!isOwned && !allowExisting) {
    throw failure('TAB_NOT_OWNED', 'Adopt this existing tab explicitly before using it.');
  }
  return { ...tab, safeUrl: url, mcpOwned: isOwned, meta };
}

async function ensureDebugger(tabId) {
  if (!attachedTabIds.has(tabId)) {
    try { await chrome.debugger.sendCommand({ tabId }, 'Page.enable'); }
    catch { await chrome.debugger.attach({ tabId }, '1.3'); }
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
    await chrome.debugger.sendCommand({ tabId }, 'DOM.enable');
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxTotalBufferSize: 8_000_000, maxResourceBufferSize: 2_000_000 });
    attachedTabIds.add(tabId);
  }
}

async function followActions() {
  return (await chrome.storage.local.get('followActions')).followActions === true;
}

async function activityGlowEnabled() {
  const stored = await chrome.storage.local.get('activityGlow');
  return stored.activityGlow !== false;
}

async function autoCloseEnabled() {
  const stored = await chrome.storage.local.get('autoCloseOnDisconnect');
  return stored.autoCloseOnDisconnect !== false;
}

async function getTabOverlay(tabId) {
  const reg = await loadTabRegistry();
  const meta = reg.get(tabId);
  const groupTitle = meta?.groupTitle || DEFAULT_GROUP_TITLE;
  const groupColor = meta?.groupColor || groupColorForTitle(groupTitle);
  const holdSession = Boolean(meta && meta.ownerClientId && !meta.sessionDone);
  return {
    groupTitle,
    groupColor,
    colorHex: GROUP_COLOR_HEX[groupColor] || '#3b82f6',
    glowEnabled: await activityGlowEnabled(),
    holdSession,
  };
}

async function listActiveGroups() {
  const reg = await loadTabRegistry();
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  const tabs = await chrome.tabs.query({});
  const ownedGroups = new Map();
  for (const tab of tabs) {
    const meta = reg.get(tab.id);
    if (!meta) continue;
    const title = meta.groupTitle || DEFAULT_GROUP_TITLE;
    const entry = ownedGroups.get(title) || {
      title,
      color: meta.groupColor || groupColorForTitle(title),
      color_hex: GROUP_COLOR_HEX[meta.groupColor] || '#3b82f6',
      group_id: Number.isInteger(tab.groupId) && tab.groupId >= 0 ? tab.groupId : null,
      tab_count: 0,
    };
    entry.tab_count++;
    if (!entry.group_id && Number.isInteger(tab.groupId) && tab.groupId >= 0) entry.group_id = tab.groupId;
    ownedGroups.set(title, entry);
  }
  for (const g of groups) {
    if (ownedGroups.has(g.title)) ownedGroups.get(g.title).group_id = g.id;
  }
  return [...ownedGroups.values()];
}

async function getStatus() {
  const reg = await loadTabRegistry();
  const groups = await listActiveGroups();
  const primary = groups[0] || null;
  return {
    connected: socketIsOpen(),
    extensionVersion: chrome.runtime.getManifest().version,
    ownedTabCount: reg.size,
    tabGroup: primary ? { id: primary.group_id, title: primary.title, windowId: null } : null,
    groups,
    browser: navigator.userAgent,
    ...controller.status(),
    dialogs: [...controller.dialogs].map(([tab_id, dialog]) => ({ tab_id, ...dialog })),
    pairingError,
    follow_actions: await followActions(),
    activity_glow: await activityGlowEnabled(),
    auto_close_on_disconnect: await autoCloseEnabled(),
  };
}

async function listTabs(includeExisting = false, clientId = null) {
  const reg = await loadTabRegistry();
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabGroups.query({}),
  ]);
  const groupMap = new Map(groups.map((group) => [group.id, group]));
  return tabs
    .filter((tab) => safePageUrl(tab.url) && (includeExisting || reg.has(tab.id)))
    .map((tab) => {
      const meta = reg.get(tab.id);
      const groupObj = Number.isInteger(tab.groupId) && tab.groupId >= 0 ? groupMap.get(tab.groupId) : null;
      return {
        tab_id: tab.id,
        title: redactText(tab.title || '').slice(0, 300),
        url: safePageUrl(tab.url),
        active: Boolean(tab.active),
        mcp_owned: Boolean(meta),
        owned_by_me: Boolean(meta && clientId && meta.ownerClientId === clientId),
        owner_client_id: meta?.ownerClientId || null,
        keep_open: Boolean(meta?.keepOpen),
        group_id: groupObj ? groupObj.id : null,
        group_title: groupObj ? (groupObj.title || '') : (meta?.groupTitle || null),
        group_color: groupObj ? groupObj.color : (meta?.groupColor || null),
      };
    });
}

async function openTab(params, clientId = null) {
  const targetUrl = navigationUrl(params.url);
  const active = (params.active !== false) && await followActions();
  const groupTitle = String(params.group || DEFAULT_GROUP_TITLE).trim().slice(0, 64) || DEFAULT_GROUP_TITLE;
  const groupColor = params.color || groupColorForTitle(groupTitle);
  const keepOpen = Boolean(params.keep_open);
  const reg = await loadTabRegistry();

  if (params.reuse) {
    const tabs = await chrome.tabs.query({});
    const candidate = tabs.find((tab) => {
      const meta = reg.get(tab.id);
      return meta && meta.groupTitle === groupTitle && (!meta.ownerClientId || !clientId || meta.ownerClientId === clientId);
    });
    if (candidate) {
      await chrome.tabs.update(candidate.id, { url: targetUrl, ...(active ? { active: true } : {}) });
      const groupId = await ensureTabGroup({
        api: chrome,
        tabId: candidate.id,
        windowId: candidate.windowId,
        storageKey: groupStorageKey(groupTitle),
        title: groupTitle,
        color: groupColor,
      });
      reg.set(candidate.id, {
        ownerClientId: clientId || reg.get(candidate.id)?.ownerClientId || null,
        groupTitle,
        groupColor,
        keepOpen: keepOpen || Boolean(reg.get(candidate.id)?.keepOpen),
        sessionDone: false,
        createdAt: reg.get(candidate.id)?.createdAt || Date.now(),
      });
      await saveTabRegistry();
      return {
        tab_id: candidate.id,
        title: candidate.title || '',
        url: safePageUrl(targetUrl),
        mcp_owned: true,
        reused: true,
        group_id: groupId,
        group_title: groupTitle,
        group_color: groupColor,
        keep_open: keepOpen,
      };
    }
  }

  const existingGroup = await findTabGroupByTitle(chrome, groupTitle);
  const tab = await chrome.tabs.create({
    url: targetUrl,
    active,
    ...(existingGroup ? { windowId: existingGroup.windowId } : {}),
  });
  try {
    const groupId = await ensureTabGroup({
      api: chrome,
      tabId: tab.id,
      windowId: tab.windowId,
      storageKey: groupStorageKey(groupTitle),
      title: groupTitle,
      color: groupColor,
    });
    reg.set(tab.id, {
      ownerClientId: clientId,
      groupTitle,
      groupColor,
      keepOpen,
      sessionDone: false,
      createdAt: Date.now(),
    });
    await saveTabRegistry();
    return {
      tab_id: tab.id,
      title: tab.title || '',
      url: safePageUrl(tab.url) || safePageUrl(targetUrl),
      mcp_owned: true,
      reused: false,
      group_id: groupId,
      group_title: groupTitle,
      group_color: groupColor,
      keep_open: keepOpen,
    };
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw new Error(`Opened the tab but could not add it to the MCP group: ${error.message}`);
  }
}

async function closeGroupTabs(groupTitle) {
  const clean = String(groupTitle || DEFAULT_GROUP_TITLE).trim();
  const reg = await loadTabRegistry();
  const tabs = await chrome.tabs.query({});
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  const matchingGroupIds = new Set(groups.filter((g) => (g.title || '').trim() === clean).map((g) => g.id));
  const toClose = tabs.filter((t) => reg.has(t.id) && (reg.get(t.id).groupTitle === clean || matchingGroupIds.has(t.groupId))).map((t) => t.id);
  if (toClose.length) await chrome.tabs.remove(toClose).catch(() => {});
  for (const id of toClose) reg.delete(id);
  await saveTabRegistry();
  return { group: clean, closed: toClose.length, closed_tab_ids: toClose };
}

async function closeMineTabs(clientId) {
  if (!clientId) return { closed: 0, closed_tab_ids: [] };
  const reg = await loadTabRegistry();
  const toClose = [];
  for (const [tabId, meta] of reg.entries()) {
    if (meta.ownerClientId === clientId) toClose.push(tabId);
  }
  if (toClose.length) await chrome.tabs.remove(toClose).catch(() => {});
  for (const id of toClose) reg.delete(id);
  await saveTabRegistry();
  return { closed: toClose.length, closed_tab_ids: toClose };
}

async function handleClientDisconnected(clientId) {
  if (!clientId) return { closed: 0, skipped: true };
  const reg = await loadTabRegistry();
  const shouldAutoClose = await autoCloseEnabled();
  const toClose = [];
  const toRelease = [];
  for (const [tabId, meta] of reg.entries()) {
    if (meta.ownerClientId !== clientId) continue;
    if (shouldAutoClose && !meta.keepOpen) {
      toClose.push(tabId);
    } else {
      meta.sessionDone = true;
      toRelease.push(tabId);
    }
  }
  if (toClose.length) await chrome.tabs.remove(toClose).catch(() => {});
  for (const id of toClose) reg.delete(id);
  for (const tabId of toRelease) {
    if (!attachedTabIds.has(tabId)) continue;
    const overlay = await getTabOverlay(tabId);
    await setActivityOverlay(chrome.debugger, tabId, {
      active: false,
      mode: 'done',
      label: `${overlay.groupTitle || 'AI'} · concluído`,
      colorHex: overlay.colorHex,
      glowEnabled: overlay.glowEnabled !== false,
      fadeAfterMs: 1400,
    }).catch(() => {});
  }
  await saveTabRegistry();
  return { closed: toClose.length, closed_tab_ids: toClose };
}

async function finishSessionTabs() {
  const reg = await loadTabRegistry();
  let changed = false;
  for (const [tabId, meta] of reg.entries()) {
    if (meta.sessionDone) continue;
    meta.sessionDone = true;
    changed = true;
    if (!attachedTabIds.has(tabId)) continue;
    const overlay = await getTabOverlay(tabId);
    await setActivityOverlay(chrome.debugger, tabId, {
      active: false,
      mode: 'done',
      label: `${overlay.groupTitle || 'AI'} · concluído`,
      colorHex: overlay.colorHex,
      glowEnabled: overlay.glowEnabled !== false,
      fadeAfterMs: 1400,
    }).catch(() => {});
  }
  if (changed) await saveTabRegistry();
}

async function setKeepOpen(tabId, keepOpen) {
  const reg = await loadTabRegistry();
  const meta = reg.get(tabId);
  if (!meta) throw failure('TAB_NOT_OWNED', 'Tab is not owned by MCP.');
  meta.keepOpen = Boolean(keepOpen);
  if (meta.keepOpen) meta.sessionDone = true;
  await saveTabRegistry();
  return { tab_id: tabId, keep_open: meta.keepOpen };
}

async function consoleForTab(params) {
  const tab = await requireTab(params.tab_id, params.allow_existing);
  await ensureDebugger(tab.id);
  const items = consoleBuffers.get(tab.id) || [];
  const limit = Math.max(1, Math.min(100, Number(params.limit) || 40));
  const result = items.filter((item) => (!params.filter || JSON.stringify(item).includes(params.filter)) && (!params.level || item.level === params.level) && (params.status === undefined || item.status === params.status)).slice(-limit);
  if (params.clear) consoleBuffers.set(tab.id, []);
  return { tab_id: tab.id, entries: result };
}

async function networkForTab(params) {
  const tab = await requireTab(params.tab_id, params.allow_existing);
  await ensureDebugger(tab.id);
  const items = networkBuffers.get(tab.id) || [];
  const limit = Math.max(1, Math.min(100, Number(params.limit) || 40));
  const result = items.filter((item) => (!params.filter || JSON.stringify(item).includes(params.filter)) && (!params.level || item.level === params.level) && (params.status === undefined || item.status === params.status)).slice(-limit);
  if (params.clear) networkBuffers.set(tab.id, []);
  return { tab_id: tab.id, requests: result.map(({ request_headers, response_headers, ...item }) => ({ ...item, ...(params.include_headers ? { request_headers, response_headers } : {}) })), note: 'Use browser_network_body for explicit response content.' };
}

async function adoptTab(tabId, clientId = null, group = null) {
  const tab = await chrome.tabs.get(tabId);
  if (!safePageUrl(tab.url)) throw failure('UNSUPPORTED_URL', 'Only HTTP and HTTPS tabs can be adopted.');
  const groupTitle = String(group || DEFAULT_GROUP_TITLE).trim() || DEFAULT_GROUP_TITLE;
  const groupColor = groupColorForTitle(groupTitle);
  await ensureTabGroup({
    api: chrome,
    tabId,
    windowId: tab.windowId,
    storageKey: groupStorageKey(groupTitle),
    title: groupTitle,
    color: groupColor,
  });
  const reg = await loadTabRegistry();
  reg.set(tabId, {
    ownerClientId: clientId,
    groupTitle,
    groupColor,
    keepOpen: true,
    sessionDone: false,
    createdAt: Date.now(),
  });
  await saveTabRegistry();
}

const controller = createController({
  api: chrome,
  requireTab,
  ensureDebugger,
  adopt: adoptTab,
  followActions,
  getTabOverlay,
  tabLifecycle: {
    closeGroup: closeGroupTabs,
    closeMine: closeMineTabs,
    setKeepOpen,
    finishSession: finishSessionTabs,
  },
  diagnostics: (method, params) => method === 'network' ? networkForTab(params) : consoleForTab(params),
  sanitize: redactText,
});

chrome.tabs.onCreated.addListener(async (tab) => {
  const activeTasks = controller.status().active_tasks || [];
  if (!tab.openerTabId || !activeTasks.some((task) => task.tab_id === tab.openerTabId)) return;
  const reg = await loadTabRegistry();
  if (!reg.has(tab.openerTabId)) return;
  const parentMeta = reg.get(tab.openerTabId);
  reg.set(tab.id, {
    ownerClientId: parentMeta.ownerClientId,
    groupTitle: parentMeta.groupTitle,
    groupColor: parentMeta.groupColor,
    keepOpen: parentMeta.keepOpen,
    sessionDone: Boolean(parentMeta.sessionDone),
    createdAt: Date.now(),
  });
  await saveTabRegistry();
  await ensureTabGroup({
    api: chrome,
    tabId: tab.id,
    windowId: tab.windowId,
    storageKey: groupStorageKey(parentMeta.groupTitle),
    title: parentMeta.groupTitle,
    color: parentMeta.groupColor,
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status !== 'complete' || !attachedTabIds.has(tabId)) return;
  const activeTasks = controller.status().active_tasks || [];
  if (activeTasks.some((task) => task.tab_id === tabId)) return;
  const overlay = await getTabOverlay(tabId).catch(() => null);
  if (!overlay?.holdSession || overlay.glowEnabled === false) return;
  await setActivityOverlay(chrome.debugger, tabId, {
    active: false,
    mode: 'standby',
    label: `${overlay.groupTitle || 'AI'} · em sessão`,
    colorHex: overlay.colorHex,
    glowEnabled: true,
    fadeAfterMs: 0,
  }).catch(() => {});
});

async function handleBrowserRequest(method, params, check, meta = {}) {
  switch (method) {
    case 'status': return getStatus();
    case 'tabs': return listTabs(Boolean(params.include_existing), meta.client_id);
    case 'open': return openTab(params, meta.client_id);
    case 'console': return consoleForTab(params);
    case 'network': return networkForTab(params);
    default: return controller.dispatch(method, params, check, meta);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'bridge-preferences') {
    const patch = {};
    if (message.follow_actions !== undefined) patch.followActions = message.follow_actions === true;
    if (message.activity_glow !== undefined) patch.activityGlow = message.activity_glow !== false;
    if (message.auto_close_on_disconnect !== undefined) patch.autoCloseOnDisconnect = message.auto_close_on_disconnect !== false;
    chrome.storage.local.set(patch).then(() => getStatus()).then(sendResponse);
    return true;
  }
  if (message?.type === 'bridge-status') {
    getStatus().then(sendResponse);
    return true;
  }
  if (message?.type === 'bridge-close-group') {
    closeGroupTabs(message.group).then(() => getStatus()).then(sendResponse);
    return true;
  }
  if (message?.type === 'bridge-control') {
    controller.control(message.action).then(sendResponse).catch((error) => sendResponse({ error: redactText(error.message) }));
    return true;
  }
  if (message?.type === 'bridge-pair') {
    chrome.storage.local.set({ pairingToken: String(message.token || '') }).then(() => {
      reconnectNow();
      sendResponse({ ok: true });
    });
    return true;
  }
  if (message?.type === 'bridge-reconnect') {
    reconnectNow();
    sendResponse({ ok: true });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 });
  connectBridge();
});
chrome.runtime.onStartup.addListener(() => connectBridge());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridge-reconnect') connectBridge();
});

connectBridge();
