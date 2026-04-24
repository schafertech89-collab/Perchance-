/* ----------------------------------------------------------------
   connectors.js — inference + tool connectors.

   A "connector" exposes a uniform interface:
     {
       id,        // stable kind id (e.g. 'openai', 'gemini', 'perchance')
       label,     // user-visible label
       supports,  // { chat: bool, image: bool, tools: bool }
       async generate(opts) -> { text, raw, toolCalls? }
     }

   The generate() contract:
     opts = {
       model, apiKey, endpoint, headers,
       messages: [{role, content}],     // OpenAI-like
       system,                          // optional system prompt (split out for providers that want it)
       temperature, maxTokens, topP,
       tools,                           // [{name, description, input_schema}]
       signal                           // AbortSignal
     }
     returns: { text: string, toolCalls: [{id, name, args}], raw: any }

   MCP connector provides .listTools/.callTool over HTTP JSON-RPC 2.0
   compliant with the Model Context Protocol Streamable-HTTP transport.
   ---------------------------------------------------------------- */

(function (global) {
  "use strict";

  // ---------------- utilities ----------------
  function normHeaders(h) {
    const out = {};
    if (!h) return out;
    if (h instanceof Headers) h.forEach((v, k) => out[k] = v);
    else Object.keys(h).forEach(k => out[k] = h[k]);
    return out;
  }

  async function postJSON(url, body, headers, signal) {
    const res = await fetch(url, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json", "Accept": "application/json" }, headers || {}),
      body: JSON.stringify(body),
      signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { _raw: text }; }
    if (!res.ok) {
      const msg = (data && (data.error?.message || data.message)) || text || res.statusText;
      const err = new Error(`${res.status} ${res.statusText}: ${msg}`);
      err.status = res.status; err.payload = data; throw err;
    }
    return data;
  }

  function messagesToPerchancePrompt(messages, system) {
    const lines = [];
    if (system) lines.push(`[system]\n${system}`);
    for (const m of messages) {
      lines.push(`[${m.role}]\n${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`);
    }
    lines.push(`[assistant]\n`);
    return lines.join("\n\n");
  }

  // ---------------- connectors registry ----------------
  const Connectors = {};

  // ---- Perchance built-in (ai-text-plugin) ----
  //
  // Wire protocol (verified against the open-source eeemoon/perchance
  // Python client at github.com/eeemoon/perchance, which mirrors what the
  // ai-text-plugin does inside a generator iframe):
  //
  //   GET  https://text-generation.perchance.org/api/verifyUser
  //        ?thread=0&__cacheBust=<rand>
  //        -> HTML containing  "userKey":"<KEY>"
  //
  //   POST https://text-generation.perchance.org/api/generate
  //        ?userKey=<KEY>&requestId=aiTextCompletion<rand>&__cacheBust=<rand>
  //        body = { generatorName: "ai-text-generator",
  //                 instruction, instructionTokenCount: 1,
  //                 startWith,   startWithTokenCount: 1,
  //                 stopSequences: [...] }
  //        -> chunked text stream; each line is either
  //             t:<JSON-encoded-string>   (append to output)
  //             data:<anything>           (stream terminator)
  //        Rate limit: response body contains "too_many_requests".
  //
  // When hosted INSIDE a Perchance generator, the ai-text-plugin exposes a
  // global that wraps the above. The global's callable form is not
  // documented on any page we can fetch (perchance.org is 403-blocked to
  // our tooling), so we probe four shapes in order and log which one
  // landed to the iframe console.
  const PERCHANCE_BASE = "https://text-generation.perchance.org/api";

  Connectors.perchance = {
    id: "perchance",
    label: "Perchance Gen",
    supports: { chat: true, tools: false, image: false, streaming: true },
    _mode: null,   // cached "callable" | ".generate" | "legacy" | "direct-http"

    async generate(opts) {
      const instruction = messagesToPerchancePrompt(opts.messages || [], opts.system);
      const pluginReq = {
        instruction,
        startWith: opts.startWith || "",
        stopSequences: opts.stopSequences || ["[user]", "[system]"],
        onChunk: opts.onChunk || null,
        onFinish: opts.onFinish || null
      };
      const httpBody = {
        generatorName: "ai-text-generator",
        instruction,
        instructionTokenCount: 1,
        startWith: pluginReq.startWith,
        startWithTokenCount: 1,
        stopSequences: pluginReq.stopSequences
      };

      // Branch 1: callable global -- await ai({...})
      if (typeof global.ai === "function") {
        return this._finish(await global.ai(pluginReq), "callable");
      }
      // Branch 2: method -- await ai.generate({...})
      if (global.ai && typeof global.ai.generate === "function") {
        return this._finish(await global.ai.generate(pluginReq), ".generate");
      }
      // Branch 3: legacy top-level -- await aiTextPluginGenerate({...})
      if (typeof global.aiTextPluginGenerate === "function") {
        return this._finish(await global.aiTextPluginGenerate(pluginReq), "legacy");
      }
      // Branch 4: direct HTTP backstop. Only succeeds when the page is
      // hosted on a *.perchance.org origin (same-site cookies + CORS).
      return this._directHttp(httpBody, opts, "direct-http");
    },

    _finish(out, mode) {
      if (this._mode !== mode) {
        this._mode = mode;
        try { console.info("[perchance] inference mode =", mode); } catch {}
      }
      const text =
        typeof out === "string" ? out :
        out?.generatedText ?? out?.text ?? out?.liveResponseText ?? "";
      return { text, raw: out, mode };
    },

    async _directHttp(body, opts, mode) {
      if (this._mode !== mode) {
        this._mode = mode;
        try { console.info("[perchance] inference mode =", mode); } catch {}
      }
      const rand = () => Math.random();
      // 1. handshake -> userKey
      let keyPage;
      try {
        const res = await fetch(
          `${PERCHANCE_BASE}/verifyUser?thread=0&__cacheBust=${rand()}`,
          { credentials: "include", signal: opts.signal }
        );
        keyPage = await res.text();
      } catch (e) {
        throw new Error("Perchance verifyUser fetch failed (host not on *.perchance.org?): " + e.message);
      }
      const m = keyPage.match(/"userKey":"([^"]+)"/);
      if (!m) {
        if (keyPage.includes("too_many_requests")) {
          throw new Error("Perchance rate limit reached. Wait ~30s and retry.");
        }
        throw new Error("Could not extract userKey. Dashboard must run on *.perchance.org for direct-HTTP mode. If hosted inside a Perchance generator, ensure the ai-text-plugin import is in the generator pane so window.ai is defined.");
      }
      const key = m[1];
      const reqId = "aiTextCompletion" + Math.floor(Math.random() * 0x40000000);
      // 2. POST generate; stream body
      const res = await fetch(
        `${PERCHANCE_BASE}/generate?userKey=${encodeURIComponent(key)}` +
        `&requestId=${encodeURIComponent(reqId)}&__cacheBust=${rand()}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          credentials: "include",
          signal: opts.signal
        }
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`Perchance generate ${res.status}: ${txt.slice(0, 200)}`);
      }
      if (!res.body || !res.body.getReader) {
        // no streaming available; best-effort full read
        const txt = await res.text();
        const pieces = [];
        for (const line of txt.split("\n")) {
          if (line.startsWith("t:")) { try { pieces.push(JSON.parse(line.slice(2))); } catch {} }
          else if (line.startsWith("data:")) break;
        }
        const full = pieces.join("");
        opts.onFinish?.({ text: full, generatedText: full });
        return { text: full, raw: null, mode };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let full = "";
      let buf = "";
      let done = false;
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith("t:")) {
            try {
              const tok = JSON.parse(line.slice(2));
              full += tok;
              opts.onChunk?.({ textChunk: tok, fullTextSoFar: full, isFromStartWith: false });
            } catch {}
          } else if (line.startsWith("data:")) {
            done = true;
            break;
          }
        }
      }
      opts.onFinish?.({ text: full, generatedText: full, liveResponseText: full });
      return { text: full, raw: null, mode };
    }
  };

  // ---- OpenAI-compatible chat completions (OpenAI, Groq, Together, OpenRouter, LM Studio, etc.) ----
  Connectors.openai = {
    id: "openai",
    label: "OpenAI-compatible",
    supports: { chat: true, tools: true, image: false },
    async generate(opts) {
      const endpoint = (opts.endpoint || "https://api.openai.com/v1") + "/chat/completions";
      const msgs = [];
      if (opts.system) msgs.push({ role: "system", content: opts.system });
      for (const m of opts.messages || []) msgs.push({ role: m.role, content: m.content });
      const body = {
        model: opts.model || "gpt-4o-mini",
        messages: msgs,
        temperature: opts.temperature ?? 0.7,
        top_p: opts.topP ?? 1,
        max_tokens: opts.maxTokens ?? 1024
      };
      if (opts.tools && opts.tools.length) {
        body.tools = opts.tools.map(t => ({
          type: "function",
          function: { name: t.name, description: t.description || "", parameters: t.input_schema || { type: "object", properties: {} } }
        }));
        body.tool_choice = "auto";
      }
      const headers = Object.assign(
        { "Authorization": `Bearer ${opts.apiKey || ""}` },
        normHeaders(opts.headers)
      );
      const data = await postJSON(endpoint, body, headers, opts.signal);
      const choice = data.choices && data.choices[0];
      const text = choice?.message?.content || "";
      const toolCalls = (choice?.message?.tool_calls || []).map(tc => ({
        id: tc.id,
        name: tc.function?.name,
        args: safeParse(tc.function?.arguments)
      }));
      return { text, toolCalls, raw: data };
    }
  };

  // ---- Anthropic (Claude) messages API ----
  Connectors.anthropic = {
    id: "anthropic",
    label: "Anthropic Claude",
    supports: { chat: true, tools: true, image: true },
    async generate(opts) {
      const endpoint = (opts.endpoint || "https://api.anthropic.com/v1") + "/messages";
      const msgs = (opts.messages || []).map(m => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content
      }));
      const body = {
        model: opts.model || "claude-opus-4-7",
        max_tokens: opts.maxTokens ?? 1024,
        temperature: opts.temperature ?? 0.7,
        system: opts.system || undefined,
        messages: msgs
      };
      if (opts.tools && opts.tools.length) {
        body.tools = opts.tools.map(t => ({
          name: t.name,
          description: t.description || "",
          input_schema: t.input_schema || { type: "object", properties: {} }
        }));
      }
      const headers = Object.assign(
        {
          "x-api-key": opts.apiKey || "",
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true"
        },
        normHeaders(opts.headers)
      );
      const data = await postJSON(endpoint, body, headers, opts.signal);
      let text = "";
      const toolCalls = [];
      for (const block of data.content || []) {
        if (block.type === "text") text += block.text;
        else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, args: block.input || {} });
      }
      return { text, toolCalls, raw: data };
    }
  };

  // ---- Google Gemini (Generative Language API, v1beta) ----
  Connectors.gemini = {
    id: "gemini",
    label: "Gemini",
    supports: { chat: true, tools: true, image: true },
    async generate(opts) {
      const model = opts.model || "gemini-1.5-pro";
      const endpoint = (opts.endpoint || "https://generativelanguage.googleapis.com/v1beta")
        + `/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey || "")}`;
      const contents = (opts.messages || []).map(m => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }]
      }));
      const body = {
        contents,
        systemInstruction: opts.system ? { parts: [{ text: opts.system }] } : undefined,
        generationConfig: {
          temperature: opts.temperature ?? 0.7,
          topP: opts.topP ?? 1,
          maxOutputTokens: opts.maxTokens ?? 1024
        }
      };
      if (opts.tools && opts.tools.length) {
        body.tools = [{
          functionDeclarations: opts.tools.map(t => ({
            name: t.name,
            description: t.description || "",
            parameters: t.input_schema || { type: "object", properties: {} }
          }))
        }];
      }
      const data = await postJSON(endpoint, body, normHeaders(opts.headers), opts.signal);
      const cand = data.candidates?.[0];
      const parts = cand?.content?.parts || [];
      let text = "";
      const toolCalls = [];
      for (const p of parts) {
        if (p.text) text += p.text;
        if (p.functionCall) toolCalls.push({ id: null, name: p.functionCall.name, args: p.functionCall.args || {} });
      }
      return { text, toolCalls, raw: data };
    }
  };

  // ---- Stable Diffusion (image, simple text->image connector) ----
  Connectors.stableDiffusion = {
    id: "stable-diffusion",
    label: "Stable Diffusion",
    supports: { chat: false, image: true, tools: false },
    async generate(opts) {
      const endpoint = opts.endpoint || "https://stablediffusionapi.com/api/v3/text2img";
      const body = {
        key: opts.apiKey || "",
        prompt: opts.prompt || (opts.messages || []).map(m => m.content).join("\n"),
        width: opts.width || 512,
        height: opts.height || 512,
        samples: opts.samples || 1,
        num_inference_steps: opts.steps || 20
      };
      const data = await postJSON(endpoint, body, normHeaders(opts.headers), opts.signal);
      const url = data?.output?.[0] || data?.images?.[0] || null;
      return { text: url ? `![image](${url})` : "(no image)", image: url, raw: data };
    }
  };

  // ---- Generic REST (echo / custom backend) ----
  Connectors.custom = {
    id: "custom",
    label: "Custom REST",
    supports: { chat: true, tools: true, image: false },
    async generate(opts) {
      if (!opts.endpoint) throw new Error("Custom connector requires an endpoint URL");
      const body = {
        model: opts.model,
        messages: opts.messages,
        system: opts.system,
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
        tools: opts.tools
      };
      const headers = Object.assign(
        opts.apiKey ? { "Authorization": `Bearer ${opts.apiKey}` } : {},
        normHeaders(opts.headers)
      );
      const data = await postJSON(opts.endpoint, body, headers, opts.signal);
      const text = data.text || data.output || data.completion || data?.choices?.[0]?.message?.content || JSON.stringify(data);
      return { text, raw: data };
    }
  };

  function safeParse(s) {
    if (!s || typeof s !== "string") return s || {};
    try { return JSON.parse(s); } catch { return { _raw: s }; }
  }

  // ---------------- MCP connector (Model Context Protocol over HTTP JSON-RPC 2.0) ----------------
  // Compatible with MCP servers exposing a Streamable-HTTP endpoint.
  //   - POST initialize
  //   - POST tools/list
  //   - POST tools/call
  const MCP = {
    _sessions: new Map(),  // serverId -> { sessionId, nextId, protocolVersion }

    _url(server) {
      return server.endpoint;
    },
    _headers(server, extra) {
      const h = Object.assign(
        { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
        normHeaders(server.headers),
        extra || {}
      );
      if (server.apiKey) h["Authorization"] = `Bearer ${server.apiKey}`;
      const sess = this._sessions.get(server.id);
      if (sess?.sessionId) h["Mcp-Session-Id"] = sess.sessionId;
      return h;
    },
    _nextId(server) {
      let s = this._sessions.get(server.id);
      if (!s) { s = { nextId: 1 }; this._sessions.set(server.id, s); }
      return s.nextId++;
    },

    async _rpc(server, method, params) {
      const id = this._nextId(server);
      const body = { jsonrpc: "2.0", id, method, params: params || {} };
      const res = await fetch(this._url(server), {
        method: "POST",
        headers: this._headers(server),
        body: JSON.stringify(body)
      });
      // capture session-id header on initialize
      const sid = res.headers.get("Mcp-Session-Id") || res.headers.get("mcp-session-id");
      if (sid) {
        const s = this._sessions.get(server.id) || { nextId: 1 };
        s.sessionId = sid;
        this._sessions.set(server.id, s);
      }
      const ct = res.headers.get("Content-Type") || "";
      let data;
      if (ct.includes("text/event-stream")) {
        // Parse SSE stream; find first data: line with our id
        const text = await res.text();
        data = parseSSEForId(text, id);
      } else {
        const text = await res.text();
        try { data = JSON.parse(text); } catch { data = { _raw: text }; }
      }
      if (!res.ok) throw new Error(`MCP ${method} failed: ${res.status} ${res.statusText}`);
      if (data?.error) throw new Error(`MCP ${method} error: ${data.error.message || JSON.stringify(data.error)}`);
      return data?.result;
    },

    async initialize(server) {
      const result = await this._rpc(server, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        clientInfo: { name: "perchance-dashboard", version: "1.0.0" }
      });
      const s = this._sessions.get(server.id) || { nextId: 1 };
      s.protocolVersion = result?.protocolVersion;
      s.serverInfo = result?.serverInfo;
      this._sessions.set(server.id, s);
      // send initialized notification (no id for notifications)
      try {
        await fetch(this._url(server), {
          method: "POST",
          headers: this._headers(server),
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        });
      } catch (e) {}
      return result;
    },

    async listTools(server) {
      if (!this._sessions.get(server.id)?.protocolVersion) {
        await this.initialize(server);
      }
      const result = await this._rpc(server, "tools/list", {});
      return result?.tools || [];
    },

    async callTool(server, name, args) {
      if (!this._sessions.get(server.id)?.protocolVersion) {
        await this.initialize(server);
      }
      const result = await this._rpc(server, "tools/call", { name, arguments: args || {} });
      // Flatten content blocks into a single text string for chat usage
      const texts = [];
      for (const c of result?.content || []) {
        if (c.type === "text") texts.push(c.text);
        else texts.push(`[${c.type} content]`);
      }
      return { text: texts.join("\n"), raw: result, isError: !!result?.isError };
    },

    async disconnect(serverId) {
      this._sessions.delete(serverId);
    }
  };

  function parseSSEForId(text, id) {
    // Very light SSE parser: find "data: {...}" lines and pick JSON whose id matches
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const d = JSON.parse(payload);
        if (d?.id === id || d?.result || d?.error) return d;
      } catch {}
    }
    return null;
  }

  // ---------------- dispatcher ----------------
  function forAPI(api) {
    // pick connector by kind
    return Connectors[api.kind] || Connectors.custom;
  }

  global.PCDConnectors = Connectors;
  global.PCDMCP = MCP;
  global.PCDConnectorFor = forAPI;

})(window);
