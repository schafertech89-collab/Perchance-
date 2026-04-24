/* ----------------------------------------------------------------
   memory.js — memory-layer utilities and retrieval.

   Three layers per agent:
     1. ephemeral      — volatile scratchpad (cleared on reload)
     2. conversational — message history (persisted)
     3. knowledge      — pasted text + uploaded files (persisted)

   Plus two higher scopes:
     - project-level knowledge (shared across agents in a project)
     - global knowledge (shared across all projects)

   retrieveContext(agent, query, opts) assembles a retrieval pack:
     {
       system,         // rendered system prompt (instructions + summary)
       context,        // KB excerpts blended into the final user message
       messages,       // trimmed conversational history as chat turns
       snippets        // which KB items were chosen (for UI attribution)
     }

   A tiny BM25-ish term-frequency scorer is used for retrieval so the
   dashboard works offline and without an embedding model.
   ---------------------------------------------------------------- */

(function (global) {
  "use strict";

  // --------------- tokenizer & scoring ---------------
  const STOP = new Set([
    "the","a","an","and","or","of","in","on","to","is","are","was","were","for",
    "with","as","at","by","this","that","it","be","from","but","if","then","than",
    "so","into","over","under","about","also","just","not","no","yes"
  ]);

  function tokenize(s) {
    return (s || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s_\-']/g, " ")
      .split(/\s+/)
      .filter(w => w && w.length > 1 && !STOP.has(w));
  }

  function termFreq(tokens) {
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    return tf;
  }

  // Chunk a long document into ~400-word windows with 40-word overlap
  function chunkText(text, size = 400, overlap = 40) {
    if (!text) return [];
    const words = text.split(/\s+/);
    const chunks = [];
    for (let i = 0; i < words.length; i += (size - overlap)) {
      const slice = words.slice(i, i + size);
      if (!slice.length) break;
      chunks.push(slice.join(" "));
      if (slice.length < size) break;
    }
    return chunks;
  }

  // Score a chunk vs. a query via simple term-frequency intersection (BM25-lite).
  function scoreChunk(queryTokens, chunkTokens) {
    const qtf = termFreq(queryTokens);
    const ctf = termFreq(chunkTokens);
    let score = 0;
    for (const [term, q] of qtf) {
      const c = ctf.get(term) || 0;
      if (!c) continue;
      // TF with length normalization
      score += q * (c / (c + 1.5)) * (Math.log(1 + q));
    }
    return score;
  }

  // --------------- KB expansion ---------------
  function kbTextFor(entry) {
    // Prefer extracted text; fall back to snippet; for binary files, return a stub.
    return entry.text || entry.snippet || `[${entry.kind}] ${entry.title} (${entry.size || "?"} bytes)`;
  }

  function collectKB(agent, project, globalSettings) {
    const pool = [];
    // agent-level KB
    for (const k of (agent.memory.knowledge || [])) pool.push({ scope: "agent", entry: k });
    // project-level
    for (const k of (project?.knowledge || [])) pool.push({ scope: "project", entry: k });
    // global
    for (const k of (globalSettings?.knowledge || [])) pool.push({ scope: "global", entry: k });
    return pool;
  }

  // --------------- retrieval ---------------
  function retrieveSnippets(agent, project, globalSettings, query, opts = {}) {
    const topK = opts.topK ?? 5;
    const maxChars = opts.maxChars ?? 4000;
    const qt = tokenize(query);
    if (!qt.length) return [];
    const pool = collectKB(agent, project, globalSettings);
    const scored = [];
    for (const item of pool) {
      const text = kbTextFor(item.entry);
      const chunks = chunkText(text);
      for (const chunk of chunks) {
        const s = scoreChunk(qt, tokenize(chunk));
        if (s > 0) scored.push({ scope: item.scope, entry: item.entry, chunk, score: s });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const chosen = [];
    let total = 0;
    for (const s of scored) {
      if (chosen.length >= topK) break;
      if (total + s.chunk.length > maxChars) continue;
      chosen.push(s);
      total += s.chunk.length;
    }
    return chosen;
  }

  function renderSnippetsForPrompt(snippets) {
    if (!snippets.length) return "";
    const blocks = snippets.map((s, i) => {
      const label = `[${i + 1}] ${s.entry.title || "untitled"} (${s.scope})`;
      return `${label}\n${s.chunk.trim()}`;
    });
    return "\n\nRELEVANT KNOWLEDGE:\n" + blocks.join("\n\n---\n\n");
  }

  // --------------- message trimming ---------------
  function trimMessages(messages, agent) {
    // Keep recent `convWindow` turns; if a summary exists, prepend it as system-ish context.
    const win = Math.max(4, agent.convWindow || 30);
    const tail = messages.slice(-win);
    if (agent.summary && messages.length > win) {
      tail.unshift({ role: "system", content: `Prior conversation summary:\n${agent.summary}` });
    }
    return tail;
  }

  // --------------- system prompt assembly ---------------
  function renderSystem(agent, globalSettings, extra) {
    const parts = [];
    if (globalSettings?.instructions) parts.push(globalSettings.instructions.trim());
    if (agent.instructions) parts.push(agent.instructions.trim());
    if (agent.summary) parts.push(`Long-term summary of this conversation:\n${agent.summary.trim()}`);
    if (extra) parts.push(extra.trim());
    return parts.filter(Boolean).join("\n\n");
  }

  // --------------- build full retrieval pack ---------------
  function buildContext(agent, project, globalSettings, latestUser, opts = {}) {
    const query = typeof latestUser === "string" ? latestUser : (latestUser?.content || "");
    const snippets = retrieveSnippets(agent, project, globalSettings, query, opts);
    const kbBlock = renderSnippetsForPrompt(snippets);

    // convo history (exclude the very last user turn if it was just pushed -
    // caller decides whether to append it separately)
    const history = (agent.memory.conversational || []).map(m => ({ role: m.role, content: m.content }));
    const trimmed = trimMessages(history, agent);

    // Collapse ephemeral notes into a single system-style reminder, if any.
    const ephemeral = (agent.memory.ephemeral || []).map(m => `- ${m.content}`).join("\n");
    const ephBlock = ephemeral ? `\n\nEphemeral notes:\n${ephemeral}` : "";

    const system = renderSystem(agent, globalSettings, kbBlock + ephBlock);

    return { system, messages: trimmed, snippets };
  }

  // --------------- summarization helper (prompt only) ---------------
  function summarizationPrompt(messages) {
    const transcript = messages.slice(0, -10).map(m => `${m.role}: ${m.content}`).join("\n");
    return {
      system: "You condense conversation transcripts for long-term memory.",
      user:
        "Summarize the following conversation into <= 12 bullet points. " +
        "Preserve facts, decisions, user preferences, and open threads. " +
        "Do NOT invent details.\n\nTRANSCRIPT:\n" + transcript
    };
  }

  global.PCDMemory = {
    tokenize, chunkText, scoreChunk,
    retrieveSnippets, renderSnippetsForPrompt,
    trimMessages, renderSystem, buildContext,
    summarizationPrompt
  };

})(window);
