// Jaago AI frontend: sidebar chat history, search, inline mic, theme toggle, and reminders.
const app = document.querySelector(".app");
const messagesEl = document.getElementById("messages");
const form = document.getElementById("form");
const input = document.getElementById("input");
const sendBtn = document.getElementById("send");
const voiceToggle = document.getElementById("voiceToggle");
const menuToggle = document.getElementById("menuToggle");
const sidebarBackdrop = document.getElementById("sidebarBackdrop");
const chatListEl = document.getElementById("chatList");
const chatSearchEl = document.getElementById("chatSearch");
const themeToggle = document.getElementById("themeToggle");

const DEFAULT_PLACEHOLDER = input.placeholder || "Message Jaago AI…";
const MAX_HISTORY = 10;
const MAX_DOM_MESSAGES = 40;

const history = [];
let chats = [];
let currentChatId = localStorage.getItem("jaago_active_chat") || null;

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let isListening = false;
let speechTimer = null;

if ("speechSynthesis" in window) window.speechSynthesis.getVoices();
if (localStorage.getItem("jaago_theme") === "light") document.body.classList.add("light-mode");

// --- SIDEBAR & THEME ---
function setSidebarOpen(isOpen) {
  document.body.classList.toggle("menu-open", isOpen);
  menuToggle?.setAttribute("aria-expanded", String(isOpen));
  if (sidebarBackdrop) sidebarBackdrop.hidden = !isOpen;
}

menuToggle?.addEventListener("click", () => {
  setSidebarOpen(menuToggle.getAttribute("aria-expanded") !== "true");
});
sidebarBackdrop?.addEventListener("click", () => setSidebarOpen(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setSidebarOpen(false); });
window.addEventListener("resize", () => { if (window.innerWidth > 800) setSidebarOpen(false); });

themeToggle?.addEventListener("click", () => {
  const isLight = document.body.classList.toggle("light-mode");
  localStorage.setItem("jaago_theme", isLight ? "light" : "dark");
});

// --- MESSAGES ---
function addMessage(text, kind) {
  const div = document.createElement("div");
  div.className = "msg " + kind;
  div.textContent = text;
  messagesEl.appendChild(div);
  while (messagesEl.children.length > MAX_DOM_MESSAGES) messagesEl.firstElementChild.remove();
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return div;
}

function pushHistory(role, content) {
  history.push({ role, content });
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
  while (history.length > 0 && history[0].role !== "user") history.shift();
}

function resetToWelcome() {
  currentChatId = null;
  localStorage.removeItem("jaago_active_chat");
  history.length = 0;
  messagesEl.innerHTML = "";
  app.classList.remove("chatting");
  renderChatList();
  input.focus();
}

// --- SIDEBAR CHAT HISTORY ---
function renderChatList() {
  const query = (chatSearchEl?.value || "").trim().toLowerCase();
  const visible = query ? chats.filter((c) => c.title.toLowerCase().includes(query)) : chats;

  chatListEl.innerHTML = "";
  if (visible.length === 0) {
    const empty = document.createElement("p");
    empty.className = "chat-empty";
    empty.textContent = query ? "No matching chats" : "No chats yet";
    chatListEl.appendChild(empty);
    return;
  }

  for (const chat of visible) {
    const row = document.createElement("div");
    row.className = "chat-item" + (chat.id === currentChatId ? " active" : "");
    row.setAttribute("role", "listitem");

    const title = document.createElement("span");
    title.className = "chat-item-title";
    title.textContent = chat.title;

    const del = document.createElement("button");
    del.type = "button";
    del.className = "chat-del";
    del.title = "Delete chat";
    del.textContent = "×";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteChat(chat.id);
    });

    row.append(title, del);
    row.addEventListener("click", () => openChat(chat.id));
    chatListEl.appendChild(row);
  }
}

async function loadChats() {
  try {
    const res = await fetch("/api/chats");
    if (!res.ok) return;
    chats = await res.json();
    renderChatList();

    if (currentChatId && chats.some((c) => c.id === currentChatId)) {
      await openChat(currentChatId);
    } else if (chats.length > 0 && currentChatId) {
      resetToWelcome();
    }
  } catch (err) {
    console.error("Failed to load chats:", err);
  }
}

async function openChat(chatId) {
  setSidebarOpen(false);
  window.speechSynthesis?.cancel();
  try {
    const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    if (!res.ok) return;
    const saved = await res.json();

    currentChatId = chatId;
    localStorage.setItem("jaago_active_chat", chatId);
    history.length = 0;
    messagesEl.innerHTML = "";
    app.classList.add("chatting");

    for (const msg of saved) {
      addMessage(msg.content, msg.role === "user" ? "user" : "bot");
      pushHistory(msg.role, msg.content);
    }
    renderChatList();
  } catch (err) {
    console.error("Failed to open chat:", err);
  }
}

async function deleteChat(chatId) {
  try {
    const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, { method: "DELETE" });
    if (!res.ok) return;
    chats = chats.filter((c) => c.id !== chatId);
    if (currentChatId === chatId) {
      resetToWelcome();
    } else {
      renderChatList();
    }
  } catch (err) {
    console.error("Failed to delete chat:", err);
  }
}

chatSearchEl?.addEventListener("input", renderChatList);

document.getElementById("newChat")?.addEventListener("click", () => {
  setSidebarOpen(false);
  window.speechSynthesis?.cancel();
  resetToWelcome();
});

// --- TEXT-TO-SPEECH ---
function speak(text) {
  if (!("speechSynthesis" in window) || !text) return;
  const clean = text.replace(/[*#_`~]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return;

  const synth = window.speechSynthesis;
  clearTimeout(speechTimer);

  const run = () => {
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = "en-IN";
    const voices = synth.getVoices();
    u.voice = voices.find((v) => v.lang === "en-IN") || voices.find((v) => v.lang.startsWith("en")) || null;
    synth.resume();
    synth.speak(u);
  };

  if (synth.speaking || synth.pending) {
    synth.cancel();
    speechTimer = setTimeout(run, 80);
  } else {
    run();
  }
}

// --- INLINE MIC ---
function setListening(active) {
  isListening = active;
  voiceToggle.classList.toggle("is-active", active);
  voiceToggle.setAttribute("aria-pressed", String(active));
  voiceToggle.title = active ? "Stop listening" : "Voice input";
  input.placeholder = active ? "Listening..." : DEFAULT_PLACEHOLDER;
}

function setupMic() {
  if (!SpeechRecognition) {
    voiceToggle.disabled = true;
    voiceToggle.title = "Voice input not supported in this browser";
    return;
  }

  recognition = new SpeechRecognition();
  recognition.lang = "en-US";
  recognition.continuous = false;
  recognition.interimResults = true;

  recognition.onstart = () => setListening(true);
  recognition.onresult = (event) => {
    let transcript = "";
    let isFinal = false;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
      if (event.results[i].isFinal) isFinal = true;
    }
    const text = transcript.trim();
    if (!text) return;
    input.value = text;
    if (isFinal && !sendBtn.disabled) {
      recognition.stop();
      input.value = "";
      sendMessage(text);
    }
  };
  recognition.onerror = (event) => {
    setListening(false);
    if (event.error === "no-speech" || event.error === "aborted") return;
    input.placeholder =
      event.error === "network"
        ? "Mic blocked in Edge — open in Chrome"
        : event.error === "not-allowed"
        ? "Allow mic permission to speak"
        : `Mic error: ${event.error}`;
  };
  recognition.onend = () => { if (isListening) setListening(false); };
}

setupMic();

voiceToggle.addEventListener("click", () => {
  if (!recognition) return;
  if (isListening) {
    recognition.stop();
  } else {
    window.speechSynthesis?.cancel();
    try { recognition.start(); } catch { setListening(false); }
  }
});

// --- SEND MESSAGE ---
async function sendMessage(text) {
  window.speechSynthesis?.cancel();
  app.classList.add("chatting");
  addMessage(text, "user");
  pushHistory("user", text);

  const thinking = addMessage("Thinking…", "bot thinking");
  sendBtn.disabled = true;

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatId: currentChatId, messages: history }),
    });

    const rawText = await res.text();
    let data = {};
    try { data = rawText ? JSON.parse(rawText) : {}; } catch {
      throw new Error(`Invalid server response (${res.status}). Open http://localhost:3000.`);
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);

    thinking.className = "msg bot";
    thinking.textContent = data.reply;
    pushHistory("assistant", data.reply);
    speak(data.reply);

    if (data.chatId) {
      const existingIdx = chats.findIndex((c) => c.id === data.chatId);
      if (existingIdx === -1) {
        chats.unshift({ id: data.chatId, title: data.chatTitle || text.slice(0, 48) });
      } else {
        const [moved] = chats.splice(existingIdx, 1);
        chats.unshift(moved);
      }
      currentChatId = data.chatId;
      localStorage.setItem("jaago_active_chat", currentChatId);
      renderChatList();
    }
  } catch (err) {
    thinking.className = "msg bot error";
    thinking.textContent = err.message;
    history.pop();
  } finally {
    sendBtn.disabled = false;
    input.focus();
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || sendBtn.disabled) return;
  input.value = "";
  sendMessage(text);
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    input.value = chip.dataset.prompt;
    input.focus();
  });
});

// --- REMINDERS ---
document.addEventListener("click", () => {
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
}, { once: true });

async function checkDueReminders() {
  try {
    const res = await fetch("/api/reminders/due");
    if (!res.ok) return;
    const dueTasks = await res.json();
    for (const task of dueTasks) {
      app.classList.add("chatting");
      addMessage(`⏰ Reminder: ${task.title}`, "bot");
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification("Jaago AI Reminder", { body: task.title });
      }
      if (!isListening) speak(`Reminder: ${task.title}`);
    }
  } catch (err) {
    console.error("Reminder check failed:", err);
  }
}

loadChats();
checkDueReminders();
setInterval(checkDueReminders, 30000);