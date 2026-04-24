/* ----------------------------------------------------------------
   store.js — state, persistence, and domain operations.
   No framework: plain objects + a pub/sub event bus.
   Persisted to localStorage; files are persisted to IndexedDB so
   uploaded knowledge-base docs do not bloat the JSON tree.
   ---------------------------------------------------------------- */

(function (global) {
  "use strict";

  const STORAGE_KEY = "perchance.dashboard.v1";
  const DB_NAME = "perchance-dashboard";
  const DB_VERSION = 1;

  // ------------------- event bus -------------------
  const listeners = new Map();
  const Bus = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, payload) {
      (listeners.get(ev) || []).forEach(fn => {
        try { fn(payload); } catch (e) { console.error("bus handler", ev, e); }
      });
    }
  };

  // ------------------- IndexedDB (blobs) -------------------
  let _dbPromise = null;
  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("blobs")) {
          db.createObjectStore("blobs", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _dbPromise;
  }
  async function putBlob(id, data, meta) {
    const db = await openDB();
    return new Promise((res, rej) => {
      const tx = db.transaction("blobs", "readwrite");
      tx.objectStore("blobs").put({ id, data, meta, t: Date.now() });
      tx.oncomplete = () => res(id);
      tx.onerror = () => rej(tx.error);
    });
  }
  async function getBlob(id) {
    const db = await openDB();
    return new Promise((res, rej) => {
      const tx = db.transaction("blobs", "readonly");
      const rq = tx.objectStore("blobs").get(id);
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }
  async function delBlob(id) {
    const db = await openDB();
    return new Promise((res, rej) => {
      const tx = db.transaction("blobs", "readwrite");
      tx.objectStore("blobs").delete(id);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }

  // ------------------- helpers -------------------
  const uid = (prefix = "id") =>
    prefix + "_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);

  const now = () => Date.now();

  function clone(x) {
    return typeof structuredClone === "function" ? structuredClone(x) : JSON.parse(JSON.stringify(x));
  }

  // ------------------- default shapes -------------------
  function defaultAgent(name = "Agent 1") {
    return {
      id: uid("ag"),
      name,
      createdAt: now(),
      instructions:
        "You are a helpful assistant. Follow user instructions precisely. " +
        "Use available tools when they help. Cite sources from the knowledge base when relevant.",
      model: "perchance-gen",
      params: { temperature: 0.7, maxTokens: 1024, topP: 1 },
      apis: [],            // list of API connection ids enabled
      mcps: [],            // list of MCP server ids enabled
      memory: {
        ephemeral: [],     // {id, role, content, t}  (cleared on reload)
        conversational: [],// {id, role, content, t}  (persisted)
        knowledge: []      // {id, title, kind: 'text'|'file', size, blobId?, snippet}
      },
      summary: "",
      convWindow: 30,
      convSummarize: true
    };
  }

  function defaultSwarm(name = "Agent Swarm A") {
    const a = defaultAgent("Agent 1");
    return {
      id: uid("sw"),
      name,
      createdAt: now(),
      agents: [a]
    };
  }

  function defaultProject(name = "Project 1") {
    return {
      id: uid("pr"),
      name,
      createdAt: now(),
      swarms: [defaultSwarm("Agent Swarm A")],
      knowledge: [] // project-level KB (shared with all agents in project)
    };
  }

  function defaultState() {
    return {
      version: 1,
      global: {
        user: "guest",
        theme: "light",
        instructions: "",
        apis: [
          {
            id: "perchance-builtin",
            name: "Perchance Gen",
            kind: "perchance",
            endpoint: "",
            apiKey: "",
            headers: {},
            note: "Built-in Perchance ai-text-plugin (no key required when hosted on perchance.org)"
          }
        ],
        mcps: [],
        knowledge: []
      },
      projects: [defaultProject("Project 1")],
      // view state (also persisted so reloading restores the workspace)
      view: {
        openTabs: [],      // [{ key, kind: 'agent'|'project'|'swarm'|'global', refs: {...}, title }]
        activeTab: null,
        splitRight: null   // when set, panes split; activeTab=left, splitRight=right
      }
    };
  }

  // ------------------- state -------------------
  let state;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    state = raw ? JSON.parse(raw) : defaultState();
    if (!state.version) state = defaultState();
    // Ensure arrays exist (schema evolution tolerance)
    state.global = state.global || {};
    state.global.apis = state.global.apis || [];
    state.global.mcps = state.global.mcps || [];
    state.global.knowledge = state.global.knowledge || [];
    state.projects = state.projects || [];
    state.view = state.view || { openTabs: [], activeTab: null, splitRight: null };
  } catch (e) {
    console.error("failed to parse persisted state, using defaults", e);
    state = defaultState();
  }

  let _saveTimer = null;
  function save() {
    clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => {
      try {
        const copy = clone(state);
        // strip ephemeral memory from saved state
        copy.projects.forEach(p => p.swarms.forEach(s => s.agents.forEach(a => {
          a.memory.ephemeral = [];
        })));
        localStorage.setItem(STORAGE_KEY, JSON.stringify(copy));
      } catch (e) {
        console.error("failed to persist state", e);
      }
    }, 120);
  }

  function emitChange(kind, payload) {
    save();
    Bus.emit("state:change", { kind, payload, state });
    if (kind) Bus.emit(kind, payload);
  }

  // ------------------- accessors -------------------
  function getState() { return state; }
  function getProjects() { return state.projects; }
  function getGlobal() { return state.global; }
  function findProject(pid) { return state.projects.find(p => p.id === pid); }
  function findSwarm(pid, sid) { return (findProject(pid) || {}).swarms?.find(s => s.id === sid); }
  function findAgent(pid, sid, aid) { return (findSwarm(pid, sid) || {}).agents?.find(a => a.id === aid); }

  function resolveAgentByPath(refs) {
    if (!refs) return null;
    return findAgent(refs.projectId, refs.swarmId, refs.agentId);
  }

  // ------------------- mutations: projects / swarms / agents -------------------
  function createProject(name) {
    const p = defaultProject(name || "New Project");
    state.projects.push(p);
    emitChange("project:create", p);
    return p;
  }
  function renameProject(pid, name) {
    const p = findProject(pid); if (!p) return;
    p.name = name; emitChange("project:update", p);
  }
  function deleteProject(pid) {
    state.projects = state.projects.filter(p => p.id !== pid);
    // close any open tabs referencing project
    state.view.openTabs = state.view.openTabs.filter(t => t.refs?.projectId !== pid);
    if (state.view.openTabs.length === 0) state.view.activeTab = null;
    emitChange("project:delete", pid);
  }

  function createSwarm(pid, name) {
    const p = findProject(pid); if (!p) return null;
    const s = {
      id: uid("sw"),
      name: name || "New Swarm",
      createdAt: now(),
      agents: [defaultAgent("Agent 1")]
    };
    p.swarms.push(s);
    emitChange("swarm:create", { pid, swarm: s });
    return s;
  }
  function renameSwarm(pid, sid, name) {
    const s = findSwarm(pid, sid); if (!s) return;
    s.name = name; emitChange("swarm:update", { pid, swarm: s });
  }
  function deleteSwarm(pid, sid) {
    const p = findProject(pid); if (!p) return;
    p.swarms = p.swarms.filter(s => s.id !== sid);
    state.view.openTabs = state.view.openTabs.filter(t => t.refs?.swarmId !== sid);
    emitChange("swarm:delete", { pid, sid });
  }

  function createAgent(pid, sid, patch) {
    const s = findSwarm(pid, sid); if (!s) return null;
    const a = Object.assign(defaultAgent("Agent " + (s.agents.length + 1)), patch || {});
    s.agents.push(a);
    emitChange("agent:create", { pid, sid, agent: a });
    return a;
  }
  function updateAgent(pid, sid, aid, patch) {
    const a = findAgent(pid, sid, aid); if (!a) return;
    Object.assign(a, patch);
    emitChange("agent:update", { pid, sid, agent: a });
  }
  function deleteAgent(pid, sid, aid) {
    const s = findSwarm(pid, sid); if (!s) return;
    s.agents = s.agents.filter(a => a.id !== aid);
    state.view.openTabs = state.view.openTabs.filter(t => t.refs?.agentId !== aid);
    emitChange("agent:delete", { pid, sid, aid });
  }

  // ------------------- memory operations -------------------
  function pushMemory(pid, sid, aid, layer, entry) {
    const a = findAgent(pid, sid, aid); if (!a) return null;
    if (!a.memory[layer]) a.memory[layer] = [];
    const item = Object.assign({ id: uid("m"), t: now() }, entry);
    a.memory[layer].push(item);
    emitChange("memory:push", { pid, sid, aid, layer, item });
    // optional auto-summarize conversation memory
    if (layer === "conversational" && a.convSummarize) {
      maybeSummarize(a);
    }
    return item;
  }
  function removeMemory(pid, sid, aid, layer, mid) {
    const a = findAgent(pid, sid, aid); if (!a) return;
    const list = a.memory[layer] || [];
    const i = list.findIndex(x => x.id === mid);
    if (i < 0) return;
    const [removed] = list.splice(i, 1);
    if (removed.blobId) delBlob(removed.blobId).catch(() => {});
    emitChange("memory:remove", { pid, sid, aid, layer, mid });
  }
  function clearLayer(pid, sid, aid, layer) {
    const a = findAgent(pid, sid, aid); if (!a) return;
    (a.memory[layer] || []).forEach(x => { if (x.blobId) delBlob(x.blobId).catch(() => {}); });
    a.memory[layer] = [];
    emitChange("memory:clear", { pid, sid, aid, layer });
  }

  function maybeSummarize(agent) {
    // No-op placeholder — actual LLM summarization happens in app.js
    // via the active model when convWindow is exceeded.
    // This function just emits an event so app.js can decide.
    if ((agent.memory.conversational || []).length > (agent.convWindow || 30)) {
      Bus.emit("memory:needs-summary", agent);
    }
  }

  // ------------------- global settings -------------------
  function upsertAPI(api) {
    const g = state.global;
    const i = g.apis.findIndex(x => x.id === api.id);
    if (i >= 0) g.apis[i] = api; else g.apis.push(Object.assign({ id: uid("api") }, api));
    emitChange("global:api:update", api);
  }
  function deleteAPI(id) {
    state.global.apis = state.global.apis.filter(a => a.id !== id);
    // remove from any agent referencing it
    state.projects.forEach(p => p.swarms.forEach(s => s.agents.forEach(a => {
      a.apis = (a.apis || []).filter(x => x !== id);
    })));
    emitChange("global:api:delete", id);
  }
  function upsertMCP(srv) {
    const g = state.global;
    const i = g.mcps.findIndex(x => x.id === srv.id);
    if (i >= 0) g.mcps[i] = srv; else g.mcps.push(Object.assign({ id: uid("mcp") }, srv));
    emitChange("global:mcp:update", srv);
  }
  function deleteMCP(id) {
    state.global.mcps = state.global.mcps.filter(s => s.id !== id);
    state.projects.forEach(p => p.swarms.forEach(s => s.agents.forEach(a => {
      a.mcps = (a.mcps || []).filter(x => x !== id);
    })));
    emitChange("global:mcp:delete", id);
  }
  function setGlobal(patch) {
    Object.assign(state.global, patch);
    emitChange("global:update", state.global);
  }

  // ------------------- KB attachments (level: global, project, agent) -------------------
  // level = { scope: 'global' } | { scope: 'project', projectId } | { scope: 'agent', projectId, swarmId, agentId, layer }
  async function attachText(level, title, text) {
    const snippet = (text || "").slice(0, 160);
    const entry = { id: uid("kb"), kind: "text", title: title || "Pasted text", size: (text || "").length, snippet, text, t: now() };
    return _placeKB(level, entry);
  }
  async function attachFile(level, file) {
    const isText = file.type.startsWith("text/") || /\.(md|markdown|txt|json|csv|html|xml|js|ts|py|rb|go|java|c|cpp|rs)$/i.test(file.name);
    let textContent = null;
    if (isText && file.size < 2_000_000) {
      try { textContent = await file.text(); } catch (e) {}
    }
    const blobId = uid("blob");
    await putBlob(blobId, file, { name: file.name, type: file.type, size: file.size });
    const entry = {
      id: uid("kb"),
      kind: "file",
      title: file.name,
      size: file.size,
      mime: file.type,
      blobId,
      snippet: (textContent || "").slice(0, 160),
      text: textContent || null,
      t: now()
    };
    return _placeKB(level, entry);
  }
  function _placeKB(level, entry) {
    if (level.scope === "global") {
      state.global.knowledge.push(entry);
      emitChange("kb:attach", { level, entry });
      return entry;
    }
    if (level.scope === "project") {
      const p = findProject(level.projectId); if (!p) return null;
      p.knowledge = p.knowledge || [];
      p.knowledge.push(entry);
      emitChange("kb:attach", { level, entry });
      return entry;
    }
    if (level.scope === "agent") {
      const a = findAgent(level.projectId, level.swarmId, level.agentId); if (!a) return null;
      const layer = level.layer || "knowledge";
      a.memory[layer] = a.memory[layer] || [];
      a.memory[layer].push(entry);
      emitChange("kb:attach", { level, entry });
      return entry;
    }
    return null;
  }
  function removeKB(level, id) {
    let list;
    if (level.scope === "global") list = state.global.knowledge;
    else if (level.scope === "project") list = (findProject(level.projectId) || {}).knowledge;
    else if (level.scope === "agent") {
      const a = findAgent(level.projectId, level.swarmId, level.agentId);
      if (!a) return;
      list = a.memory[level.layer || "knowledge"];
    }
    if (!list) return;
    const i = list.findIndex(x => x.id === id);
    if (i < 0) return;
    const [rm] = list.splice(i, 1);
    if (rm.blobId) delBlob(rm.blobId).catch(() => {});
    emitChange("kb:remove", { level, id });
  }

  // ------------------- view / tabs -------------------
  function tabKeyFor(kind, refs) {
    if (kind === "agent") return `ag:${refs.projectId}/${refs.swarmId}/${refs.agentId}`;
    if (kind === "swarm") return `sw:${refs.projectId}/${refs.swarmId}`;
    if (kind === "project") return `pr:${refs.projectId}`;
    if (kind === "global") return `gl:${refs.target || "instructions"}`;
    return "unknown";
  }
  function openTab(kind, refs, opts = {}) {
    const key = tabKeyFor(kind, refs);
    let tab = state.view.openTabs.find(t => t.key === key);
    if (!tab) {
      tab = { key, kind, refs, title: titleForTab(kind, refs) };
      state.view.openTabs.push(tab);
    }
    if (opts.splitRight) state.view.splitRight = key;
    else state.view.activeTab = key;
    emitChange("tab:open", { tab, opts });
    return tab;
  }
  function closeTab(key) {
    const i = state.view.openTabs.findIndex(t => t.key === key);
    if (i < 0) return;
    state.view.openTabs.splice(i, 1);
    if (state.view.activeTab === key) {
      state.view.activeTab = state.view.openTabs[Math.max(0, i - 1)]?.key || null;
    }
    if (state.view.splitRight === key) state.view.splitRight = null;
    emitChange("tab:close", key);
  }
  function setActiveTab(key) {
    state.view.activeTab = key;
    emitChange("tab:active", key);
  }
  function setSplit(key) {
    state.view.splitRight = key;
    emitChange("tab:split", key);
  }
  function closeSplit() {
    state.view.splitRight = null;
    emitChange("tab:split", null);
  }
  function titleForTab(kind, refs) {
    if (kind === "agent") {
      const a = findAgent(refs.projectId, refs.swarmId, refs.agentId);
      return a ? a.name : "Agent";
    }
    if (kind === "swarm") return (findSwarm(refs.projectId, refs.swarmId) || {}).name || "Swarm";
    if (kind === "project") return (findProject(refs.projectId) || {}).name || "Project";
    if (kind === "global") return "Global · " + (refs.target || "instructions");
    return "Tab";
  }

  // ------------------- export -------------------
  global.PCDStore = {
    Bus,
    // data
    getState, getGlobal, getProjects,
    findProject, findSwarm, findAgent, resolveAgentByPath,
    // mutations
    createProject, renameProject, deleteProject,
    createSwarm, renameSwarm, deleteSwarm,
    createAgent, updateAgent, deleteAgent,
    pushMemory, removeMemory, clearLayer,
    upsertAPI, deleteAPI, upsertMCP, deleteMCP, setGlobal,
    attachText, attachFile, removeKB,
    // view
    tabKeyFor, openTab, closeTab, setActiveTab, setSplit, closeSplit, titleForTab,
    // blobs
    getBlob, delBlob,
    // util
    uid, save
  };

})(window);
