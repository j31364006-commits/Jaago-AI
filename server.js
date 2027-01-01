// Jaago AI backend: multi-chat history, tasks, reminders, and long-term memory in Supabase.
import "dotenv/config";
import express from "express";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import cors from "cors";

const app = express();
app.use(cors());

const ai = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_KEY in your .env file!");
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODEL = "gemini-2.5-flash-lite";
const MAX_TOOL_STEPS = 6;
let idCounter = 0;

// --- HELPERS ---
function fromRow(row) {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes || "",
    remindAt: row.remind_at || null,
    createdAt: row.created_at,
    notified: Boolean(row.notified),
  };
}

function getLocalIsoNow() {
  const d = new Date();
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(offsetMin / 60)}:${pad(offsetMin % 60)}`
  );
}

function generateId() {
  idCounter = (idCounter + 1) % 10000;
  return `${Date.now()}-${idCounter}`;
}

const STOP_WORDS = new Set([
  "the", "a", "an", "to", "my", "i", "is", "it", "for", "of",
  "on", "in", "at", "and", "done", "task", "tasks", "remind", "me", "mark", "delete",
]);

function normalize(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function extractKeywords(text) {
  const words = normalize(text).split(" ").filter(Boolean);
  const meaningful = words.filter((w) => !STOP_WORDS.has(w));
  return meaningful.length > 0 ? meaningful : words;
}

function scoreMatch(text, query) {
  const a = normalize(text);
  const b = normalize(query);
  if (!a || !b) return 0;
  if (a === b) return 100;
  if (a.includes(b)) return 80 + (b.length / Math.max(a.length, 1)) * 10;

  const qWords = extractKeywords(query);
  const tWords = extractKeywords(text);
  if (qWords.length === 0) return 0;

  let hits = 0;
  for (const qw of qWords) {
    if (tWords.some((tw) => tw === qw || (qw.length >= 3 && (tw.includes(qw) || qw.includes(tw))))) {
      hits++;
    }
  }
  return (hits / qWords.length) * 70;
}

async function searchTasksInDb(query, limit = 100) {
  const keywords = extractKeywords(query).slice(0, 6);
  let dbQuery = supabase
    .from("tasks")
    .select("*")
    .order("remind_at", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: true })
    .limit(limit);

  if (keywords.length > 0) {
    dbQuery = dbQuery.or(keywords.map((k) => `title.ilike.%${k}%,notes.ilike.%${k}%`).join(","));
  }

  const { data, error } = await dbQuery;
  if (error) throw new Error(`Database search failed: ${error.message}`);

  return (data || [])
    .map(fromRow)
    .map((task) => ({
      task,
      score: Math.max(scoreMatch(task.title, query), task.notes ? scoreMatch(task.notes, query) * 0.8 : 0),
    }))
    .filter((entry) => entry.score >= 30)
    .sort((a, b) => b.score - a.score);
}

async function loadMemories() {
  const { data, error } = await supabase
    .from("memories")
    .select("id, fact")
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) return [];
  return data || [];
}

async function persistChatTurn(chatId, userContent, assistantContent) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let activeChatId = chatId;
  let chatTitle = null;

  if (!activeChatId) {
    activeChatId = generateId();
    chatTitle = userContent.replace(/\s+/g, " ").trim().slice(0, 48) || "New chat";
    const { error } = await supabase
      .from("chats")
      .insert([{ id: activeChatId, title: chatTitle, updated_at: nowIso }]);
    if (error) console.error("Create chat failed:", error.message);
  } else {
    const { error } = await supabase
      .from("chats")
      .update({ updated_at: nowIso })
      .eq("id", activeChatId);
    if (error) console.error("Update chat timestamp failed:", error.message);
  }

  const { error: msgErr } = await supabase.from("messages").insert([
    { chat_id: activeChatId, role: "user", content: userContent, created_at: nowIso },
    { chat_id: activeChatId, role: "assistant", content: assistantContent, created_at: new Date(now + 1).toISOString() },
  ]);
  if (msgErr) console.error("Save messages failed:", msgErr.message);

  return { chatId: activeChatId, chatTitle };
}

// --- TOOLS ---
const assistantTools = [
  {
    functionDeclarations: [
      {
        name: "add_task",
        description: "Save a new task or reminder for the user.",
        parameters: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING", description: "Clear description of the task" },
            remindAt: { type: "STRING", description: "Optional ISO 8601 date-time WITH local timezone offset." },
            notes: { type: "STRING", description: "Optional extra details" },
          },
          required: ["title"],
        },
      },
      {
        name: "get_tasks",
        description: "List or search saved tasks.",
        parameters: {
          type: "OBJECT",
          properties: {
            search: { type: "STRING", description: "Optional keywords to search for" },
            limit: { type: "NUMBER", description: "Max tasks to return (default 50, max 200)" },
            offset: { type: "NUMBER", description: "Start index for pagination (default 0)" },
          },
        },
      },
      {
        name: "complete_task",
        description: "Mark a task as completed and permanently delete it.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", description: "Exact task id from get_tasks" },
            title: { type: "STRING", description: "Title or keywords matching the task" },
          },
        },
      },
      {
        name: "update_task",
        description: "Update a saved task's title, reminder time, or notes by id.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", description: "Exact task id from get_tasks" },
            title: { type: "STRING", description: "Updated title" },
            remindAt: { type: "STRING", description: "New ISO 8601 date-time or empty string to clear." },
            notes: { type: "STRING", description: "Updated notes" },
          },
          required: ["id"],
        },
      },
      {
        name: "delete_task",
        description: "Permanently delete a saved task.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", description: "Exact task id from get_tasks" },
            title: { type: "STRING", description: "Title or keywords if id is unknown" },
          },
        },
      },
      {
        name: "save_memory",
        description: "Save a permanent personal fact about the user across all future chats.",
        parameters: {
          type: "OBJECT",
          properties: {
            fact: { type: "STRING", description: "Short, clear fact to remember" },
          },
          required: ["fact"],
        },
      },
      {
        name: "forget_memory",
        description: "Delete a saved personal memory.",
        parameters: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", description: "Exact memory id shown in Saved Memories" },
            keyword: { type: "STRING", description: "Keyword matching the memory if id is unknown" },
          },
        },
      },
    ],
  },
];

// --- TOOL EXECUTOR ---
async function removeTaskByIdOrTitle(args = {}, minScore = 35) {
  let targetId = args.id !== undefined && String(args.id).trim() !== "" ? String(args.id).trim() : null;

  if (!targetId && args.title) {
    const scored = (await searchTasksInDb(args.title, 100)).filter((e) => e.score >= minScore);
    if (scored.length === 1 || (scored.length > 1 && scored[0].score - scored[1].score >= 15)) {
      targetId = scored[0].task.id;
    } else if (scored.length > 1) {
      return { status: "multiple_matches", matches: scored.slice(0, 10).map((e) => e.task) };
    }
  }

  if (!targetId) return { status: "not_found", message: "No matching task found." };

  const { data, error } = await supabase.from("tasks").delete().eq("id", targetId).select();
  if (error) throw new Error(`Delete failed: ${error.message}`);
  if (!data || data.length === 0) return { status: "not_found", message: "No matching task found." };
  return { status: "deleted", task: fromRow(data[0]) };
}

async function executeTool(name, args = {}) {
  if (name === "add_task") {
    const remindAt = args.remindAt && !Number.isNaN(Date.parse(args.remindAt)) ? new Date(args.remindAt).toISOString() : null;
    const row = {
      id: generateId(),
      title: String(args.title || "").trim(),
      notes: args.notes ? String(args.notes).trim() : "",
      remind_at: remindAt,
      created_at: new Date().toISOString(),
      notified: false,
    };
    const { data, error } = await supabase.from("tasks").insert([row]).select().single();
    if (error) throw new Error(`Save failed: ${error.message}`);
    return { status: "saved", task: fromRow(data) };
  }

  if (name === "get_tasks") {
    const safeLimit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
    const safeOffset = Math.max(0, Number(args.offset) || 0);
    if (args.search && String(args.search).trim() !== "") {
      const matches = (await searchTasksInDb(args.search, 200)).map((e) => e.task);
      const page = matches.slice(safeOffset, safeOffset + safeLimit);
      return { totalMatching: matches.length, returned: page.length, tasks: page };
    }
    const { data, count, error } = await supabase
      .from("tasks")
      .select("*", { count: "exact" })
      .order("remind_at", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: true })
      .range(safeOffset, safeOffset + safeLimit - 1);
    if (error) throw new Error(`Load tasks failed: ${error.message}`);
    const tasks = (data || []).map(fromRow);
    return { totalTasks: count ?? tasks.length, returned: tasks.length, tasks };
  }

  if (name === "complete_task") {
    const res = await removeTaskByIdOrTitle(args, 35);
    return res.status === "deleted" ? { ...res, status: "completed_and_deleted" } : res;
  }

  if (name === "delete_task") return await removeTaskByIdOrTitle(args, 40);

  if (name === "update_task") {
    const updates = {};
    if (typeof args.title === "string" && args.title.trim()) updates.title = args.title.trim();
    if (typeof args.notes === "string") updates.notes = args.notes.trim();
    if (args.remindAt !== undefined) {
      if (args.remindAt === "") {
        updates.remind_at = null;
        updates.notified = false;
      } else if (!Number.isNaN(Date.parse(args.remindAt))) {
        updates.remind_at = new Date(args.remindAt).toISOString();
        updates.notified = false;
      }
    }
    const { data, error } = await supabase.from("tasks").update(updates).eq("id", String(args.id)).select();
    if (error) throw new Error(`Update failed: ${error.message}`);
    if (!data || data.length === 0) return { status: "not_found" };
    return { status: "updated", task: fromRow(data[0]) };
  }

  if (name === "save_memory") {
    const fact = String(args.fact || "").trim().slice(0, 300);
    if (!fact) return { status: "error", message: "Empty memory fact." };
    const existing = await loadMemories();
    if (existing.some((m) => normalize(m.fact) === normalize(fact))) return { status: "already_saved", fact };
    const { data, error } = await supabase
      .from("memories")
      .insert([{ id: generateId(), fact, created_at: new Date().toISOString() }])
      .select()
      .single();
    if (error) throw new Error(`Memory save failed: ${error.message}`);
    return { status: "memory_saved", memory: data };
  }

  if (name === "forget_memory") {
    let targetId = args.id ? String(args.id).trim() : null;
    if (!targetId && args.keyword) {
      const existing = await loadMemories();
      const scored = existing
        .map((m) => ({ m, score: scoreMatch(m.fact, args.keyword) }))
        .filter((e) => e.score >= 35)
        .sort((a, b) => b.score - a.score);
      if (scored.length > 0) targetId = scored[0].m.id;
    }
    if (!targetId) return { status: "not_found" };
    const { data, error } = await supabase.from("memories").delete().eq("id", targetId).select();
    if (error) throw new Error(`Memory delete failed: ${error.message}`);
    if (!data || data.length === 0) return { status: "not_found" };
    return { status: "memory_deleted", memory: data[0] };
  }

  return { status: "error", message: `Unknown tool: ${name}` };
}

function buildFallbackReply(action) {
  if (!action) return "Done!";
  const { name, result } = action;
  if (name === "add_task" && result.status === "saved") {
    const timeText = result.task.remindAt ? ` and set a reminder for ${new Date(result.task.remindAt).toLocaleString()}` : "";
    return `Got it! I saved "${result.task.title}"${timeText}.`;
  }
  if (name === "complete_task" && result.status === "completed_and_deleted") {
    return `Done! I marked "${result.task.title}" as completed and deleted it.`;
  }
  if (name === "delete_task" && result.status === "deleted") return `Deleted "${result.task.title}" from your tasks.`;
  if (name === "update_task" && result.status === "updated") return `Updated your task: "${result.task.title}".`;
  if (name === "save_memory") return "Got it, I'll remember that!";
  if (name === "forget_memory" && result.status === "memory_deleted") return "Done, I've forgotten that.";
  if (name === "get_tasks") {
    if (!result.tasks?.length) return "You have no pending tasks right now.";
    return "Here are your pending tasks:\n" + result.tasks.map((t, i) => `${i + 1}. ${t.title}`).join("\n");
  }
  return "Done!";
}

// --- PERSONALITY & GEMINI CALLER ---
const BASE_SYSTEM_PROMPT = `You are Jaago AI, a friendly and smart personal assistant.
Your creator is Jagan. If asked who created you, say that Jagan created you.
Explain things in simple, clear language. Be helpful with learning, writing, coding, ideas, and daily tasks.
Always use the provided tools for tasks and personal memories (save_memory / forget_memory).
When completing a task, calling complete_task automatically deletes it.
Always verify tool results before confirming an action.`;

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

async function callGemini(contents, systemInstruction) {
  try {
    const model = ai.getGenerativeModel({ model: MODEL, systemInstruction, tools: assistantTools });
    return await model.generateContent({ contents });
  } catch (err) {
    if (err.status !== 404 && !String(err.message).includes("404")) throw err;
    const fallbackModel = ai.getGenerativeModel({ model: FALLBACK_MODEL, systemInstruction, tools: assistantTools });
    return await fallbackModel.generateContent({ contents });
  }
}

// --- ROUTES ---
app.post("/api/chat", async (req, res) => {
  try {
    const incomingChatId = typeof req.body.chatId === "string" && req.body.chatId.trim() ? req.body.chatId.trim() : null;
    const incoming = Array.isArray(req.body.messages) ? req.body.messages : [];

    const messages = incoming
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-20)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

    while (messages.length > 0 && messages[0].role !== "user") messages.shift();
    if (messages.length === 0) return res.status(400).json({ error: "Send at least one message." });

    const latestUserMsg = messages[messages.length - 1].content;
    const memories = await loadMemories();
    const memoryBlock = memories.length
      ? `\nSaved Long-Term Memories:\n${memories.map((m) => `- [${m.id}] ${m.fact}`).join("\n")}`
      : "";

    const systemInstruction = `${BASE_SYSTEM_PROMPT}\nCurrent local date/time: ${getLocalIsoNow()} (${new Date().toString()})${memoryBlock}`;
    const contents = messages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

    let result = await callGemini(contents, systemInstruction);
    let lastToolAction = null;

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const calls = result.response.functionCalls();
      if (!calls?.length) break;
      const candidateContent = result.response.candidates?.[0]?.content;
      if (!candidateContent) break;

      const functionParts = [];
      for (const call of calls) {
        const toolResult = await executeTool(call.name, call.args || {});
        lastToolAction = { name: call.name, result: toolResult };
        const functionResponse = { name: call.name, response: toolResult };
        if (call.id) functionResponse.id = call.id;
        functionParts.push({ functionResponse });
      }

      contents.push({ ...candidateContent, role: candidateContent.role || "model" });
      contents.push({ role: "function", parts: functionParts });

      try {
        result = await callGemini(contents, systemInstruction);
      } catch (toolErr) {
        if (toolErr.status === 400) {
          contents[contents.length - 1] = { role: "user", parts: functionParts };
          try {
            result = await callGemini(contents, systemInstruction);
            continue;
          } catch {}
        }
        const fallbackReply = buildFallbackReply(lastToolAction);
        const saved = await persistChatTurn(incomingChatId, latestUserMsg, fallbackReply);
        return res.json({ reply: fallbackReply, ...saved });
      }
    }

    let reply = "";
    try { reply = result.response.text() || ""; } catch {}
    if (!reply.trim()) reply = buildFallbackReply(lastToolAction);

    const saved = await persistChatTurn(incomingChatId, latestUserMsg, reply);
    res.json({ reply, ...saved });
  } catch (err) {
    console.error("Chat error:", err);
    res.status(500).json({ error: `Jaago AI error: ${err.message || "Could not answer right now."}` });
  }
});

// List saved chats for sidebar
app.get("/api/chats", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("chats")
      .select("id, title, updated_at")
      .order("updated_at", { ascending: false })
      .limit(40);
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Load messages for a specific chat
app.get("/api/chats/:id/messages", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("messages")
      .select("role, content")
      .eq("chat_id", req.params.id)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(40);
    if (error) throw error;
    res.json((data || []).reverse());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a single chat
app.delete("/api/chats/:id", async (req, res) => {
  try {
    const { error } = await supabase.from("chats").delete().eq("id", req.params.id);
    if (error) throw error;
    res.json({ status: "deleted" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/tasks", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("tasks")
      .select("*")
      .order("remind_at", { ascending: true, nullsFirst: false })
      .order("created_at", { ascending: true });
    if (error) throw error;
    res.json((data || []).map(fromRow));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/reminders/due", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("tasks")
      .select("*")
      .eq("notified", false)
      .not("remind_at", "is", null)
      .lte("remind_at", new Date().toISOString());
    if (error) throw error;
    const dueRows = data || [];
    if (dueRows.length > 0) {
      await supabase.from("tasks").update({ notified: true }).in("id", dueRows.map((r) => r.id));
    }
    res.json(dueRows.map(fromRow));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/tasks/:id/complete", async (req, res) => {
  try {
    const result = await executeTool("complete_task", { id: req.params.id });
    if (result.status !== "completed_and_deleted") return res.status(404).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Jaago AI is running at http://localhost:${PORT}`));