#!/usr/bin/env node
/**
 * omi-railway-sync / worker.js
 *
 * Runs on Railway cron (every 30 min).
 * Pulls new Omi memories + conversations since last sync,
 * commits them as markdown files into ekawough/empire-memory,
 * and updates raw-data/.state/last_sync.json.
 *
 * Env vars required (set in Railway dashboard):
 *   OMI_API_KEY      omi_dev_...
 *   OMI_UID          PX9VVe5qaYR9viuILXWJAx6ghV02
 *   GITHUB_TOKEN     ghp_...
 *   GITHUB_REPO      ekawough/empire-memory
 *   GITHUB_BRANCH    main   (default: main)
 */

const https = require("https");

// ── config ────────────────────────────────────────────────────────────────────
const OMI_BASE          = "https://api.omi.me";
const MEMORIES_URL      = `${OMI_BASE}/v1/dev/user/memories`;
const CONVERSATIONS_URL = `${OMI_BASE}/v1/dev/user/conversations`;

const GH_REPO   = env("GITHUB_REPO",   "ekawough/empire-memory");
const GH_BRANCH = env("GITHUB_BRANCH", "main");
const STATE_PATH = "raw-data/.state/last_sync.json";

// ── helpers ───────────────────────────────────────────────────────────────────
function env(key, fallback) {
  const val = process.env[key];
  if (!val && fallback === undefined) { throw new Error(`Missing env var: ${key}`); }
  return val || fallback;
}

function get(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        if (res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode} from ${url}: ${body}`));
        } else {
          resolve(JSON.parse(body));
        }
      });
    });
    req.on("error", reject);
  });
}

function ghRequest(method, path, body) {
  const token = env("GITHUB_TOKEN");
  const data  = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.github.com",
      path,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent":  "omi-railway-sync/1.0",
        Accept:        "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
      },
    };
    const req = https.request(options, (res) => {
      let resBody = "";
      res.on("data", (d) => (resBody += d));
      res.on("end", () => {
        const parsed = resBody ? JSON.parse(resBody) : {};
        if (res.statusCode >= 400) {
          reject(new Error(`GitHub ${res.statusCode} ${method} ${path}: ${resBody}`));
        } else {
          resolve(parsed);
        }
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function ghGetFile(filePath) {
  try {
    const data = await ghRequest("GET", `/repos/${GH_REPO}/contents/${filePath}?ref=${GH_BRANCH}`);
    const content = Buffer.from(data.content, "base64").toString("utf8");
    return { content, sha: data.sha };
  } catch (e) {
    if (e.message.includes("404")) return null;
    throw e;
  }
}

async function ghPutFile(filePath, content, message, sha) {
  const body = {
    message,
    branch: GH_BRANCH,
    content: Buffer.from(content).toString("base64"),
  };
  if (sha) body.sha = sha;
  return ghRequest("PUT", `/repos/${GH_REPO}/contents/${filePath}`, body);
}

// ── slug helpers ──────────────────────────────────────────────────────────────
function toSlug(text, maxLen = 60) {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, maxLen);
}

function dateParts(isoStr) {
  const d = new Date(isoStr);
  const YYYY = d.getUTCFullYear();
  const MM   = String(d.getUTCMonth() + 1).padStart(2, "0");
  const DD   = String(d.getUTCDate()).padStart(2, "0");
  const hh   = String(d.getUTCHours()).padStart(2, "0");
  const mm   = String(d.getUTCMinutes()).padStart(2, "0");
  return { YYYY, MM, DD, hh, mm, dateStr: `${YYYY}-${MM}-${DD}`, timeStr: `${hh}${mm}` };
}

// ── markdown builders ─────────────────────────────────────────────────────────
function memoryToMarkdown(mem) {
  const lines = [
    `# ${mem.content}`,
    ``,
    `- **id**: ${mem.id}`,
    `- **category**: ${mem.structured?.category || mem.category || "general"}`,
    `- **created**: ${mem.created_at}`,
  ];
  if (mem.tags?.length) lines.push(`- **tags**: ${mem.tags.join(", ")}`);
  if (mem.structured?.emoji) lines.push(`- **emoji**: ${mem.structured.emoji}`);
  return lines.join("\n") + "\n";
}

function conversationToMarkdown(conv) {
  const lines = [
    `# Conversation: ${conv.structured?.title || conv.id}`,
    ``,
    `- **id**: ${conv.id}`,
    `- **started**: ${conv.started_at}`,
    `- **ended**: ${conv.finished_at || "ongoing"}`,
  ];
  if (conv.structured?.overview) {
    lines.push(``, `## Overview`, ``, conv.structured.overview);
  }
  if (conv.structured?.action_items?.length) {
    lines.push(``, `## Action Items`, ``);
    conv.structured.action_items.forEach((a) => lines.push(`- [ ] ${a.description || a}`));
  }
  if (conv.transcript?.length) {
    lines.push(``, `## Transcript`, ``);
    conv.transcript.slice(0, 30).forEach((seg) => {
      lines.push(`**${seg.speaker || "Speaker"}**: ${seg.text}`);
    });
    if (conv.transcript.length > 30) lines.push(`*…${conv.transcript.length - 30} more segments*`);
  }
  return lines.join("\n") + "\n";
}

// ── state ─────────────────────────────────────────────────────────────────────
async function loadState() {
  const file = await ghGetFile(STATE_PATH);
  if (!file) return { last_memory_sync: null, last_conversation_sync: null, total_memories: 0, total_conversations: 0 };
  try { return JSON.parse(file.content); }
  catch { return { last_memory_sync: null, last_conversation_sync: null, total_memories: 0, total_conversations: 0 }; }
}

async function saveState(state) {
  const existing = await ghGetFile(STATE_PATH);
  const now = new Date().toISOString();
  const content = JSON.stringify({ ...state, updated_at: now }, null, 2) + "\n";
  await ghPutFile(STATE_PATH, content, `chore: sync state ${now.slice(0, 16)}`, existing?.sha);
}

// ── fetch helpers ─────────────────────────────────────────────────────────────
async function fetchMemories(since) {
  const omiKey = env("OMI_API_KEY");
  const omiUid = env("OMI_UID");
  const headers = { Authorization: `Bearer ${omiKey}` };

  let url = `${MEMORIES_URL}?limit=50`;
  if (since) url += `&filter_by=created_at&start_date=${encodeURIComponent(since)}`;

  const data = await get(url, headers);
  const memories = data.memories || data || [];
  return Array.isArray(memories) ? memories : [];
}

async function fetchConversations(since) {
  const omiKey = env("OMI_API_KEY");
  const headers = { Authorization: `Bearer ${omiKey}` };

  let url = `${CONVERSATIONS_URL}?limit=20`;
  if (since) url += `&filter_by=started_at&start_date=${encodeURIComponent(since)}`;

  const data = await get(url, headers);
  const convs = data.memories || data.conversations || data || [];
  return Array.isArray(convs) ? convs : [];
}

// ── sync logic ────────────────────────────────────────────────────────────────
async function syncMemories(state) {
  const memories = await fetchMemories(state.last_memory_sync);
  console.log(`  Fetched ${memories.length} memories`);

  let newCount = 0;
  const seenIds = new Set(state.seen_memory_ids || []);

  for (const mem of memories) {
    if (seenIds.has(mem.id)) continue;
    seenIds.add(mem.id);

    const ts = mem.created_at || new Date().toISOString();
    const { dateStr, timeStr } = dateParts(ts);
    const slug = toSlug(mem.content || mem.id);
    const filePath = `raw-data/inbox/omi/${dateStr}/${dateStr}-${timeStr}-omi-memory-${slug}.md`;

    const existing = await ghGetFile(filePath);
    if (existing) continue;

    await ghPutFile(
      filePath,
      memoryToMarkdown(mem),
      `feat(omi): memory ${dateStr}-${timeStr} ${slug.slice(0, 40)}`,
      null
    );
    newCount++;
    console.log(`  + memory: ${filePath}`);
  }

  if (memories.length > 0) {
    const latest = memories.reduce((a, b) =>
      new Date(a.created_at) > new Date(b.created_at) ? a : b
    );
    state.last_memory_sync = latest.created_at;
  }
  state.seen_memory_ids = [...seenIds].slice(-500);
  state.total_memories = (state.total_memories || 0) + newCount;
  return newCount;
}

async function syncConversations(state) {
  const convs = await fetchConversations(state.last_conversation_sync);
  console.log(`  Fetched ${convs.length} conversations`);

  let newCount = 0;
  const seenIds = new Set(state.seen_conversation_ids || []);

  for (const conv of convs) {
    if (seenIds.has(conv.id)) continue;
    seenIds.add(conv.id);

    const ts = conv.started_at || conv.created_at || new Date().toISOString();
    const { dateStr, timeStr } = dateParts(ts);
    const title = conv.structured?.title || "conversation";
    const slug  = toSlug(title);
    const filePath = `raw-data/inbox/omi/${dateStr}/${dateStr}-${timeStr}-omi-conversation-${slug}.md`;

    const existing = await ghGetFile(filePath);
    if (existing) continue;

    await ghPutFile(
      filePath,
      conversationToMarkdown(conv),
      `feat(omi): conversation ${dateStr}-${timeStr} ${slug.slice(0, 40)}`,
      null
    );
    newCount++;
    console.log(`  + conversation: ${filePath}`);
  }

  if (convs.length > 0) {
    const latest = convs.reduce((a, b) =>
      new Date(a.started_at || a.created_at) > new Date(b.started_at || b.created_at) ? a : b
    );
    state.last_conversation_sync = latest.started_at || latest.created_at;
  }
  state.seen_conversation_ids = [...seenIds].slice(-200);
  state.total_conversations = (state.total_conversations || 0) + newCount;
  return newCount;
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  const runAt = new Date().toISOString();
  console.log(`\n[omi-sync] ${runAt}`);

  const state = await loadState();
  console.log(`  Last memory sync:       ${state.last_memory_sync || "never"}`);
  console.log(`  Last conversation sync: ${state.last_conversation_sync || "never"}`);

  const newMemories      = await syncMemories(state);
  const newConversations = await syncConversations(state);

  await saveState(state);

  const total = newMemories + newConversations;
  console.log(`\n[omi-sync] done — ${newMemories} memories, ${newConversations} conversations pushed`);
  if (total === 0) console.log("  (nothing new — empire-memory is current)");
}

main().catch((err) => {
  console.error("[omi-sync] FATAL:", err.message);
  process.exit(1);
});
