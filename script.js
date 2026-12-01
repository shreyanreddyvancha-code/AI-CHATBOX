/* ==========================================================================
   NovaChat — Frontend Chat Controller (Connected to Node.js + Gemini API)
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "novachat_conversations_v1";

  // DOM Elements
  const appShell = document.querySelector(".app-shell");
  const sidebarBackdrop = document.getElementById("sidebarBackdrop");
  const openSidebarBtn = document.getElementById("openSidebarBtn");
  const closeSidebarBtn = document.getElementById("closeSidebarBtn");
  const newChatBtn = document.getElementById("newChatBtn");
  const mobileNewChatBtn = document.getElementById("mobileNewChatBtn");
  const chatHistoryList = document.getElementById("chatHistoryList");

  const statusDot = document.getElementById("statusDot");
  const statusTitle = document.getElementById("statusTitle");
  const statusSubtitle = document.getElementById("statusSubtitle");
  const modelBadge = document.getElementById("modelBadge");

  const chatContainer = document.getElementById("chatContainer");
  const welcomeScreen = document.getElementById("welcomeScreen");
  const messagesList = document.getElementById("messagesList");

  const chatForm = document.getElementById("chatForm");
  const messageInput = document.getElementById("messageInput");
  const sendBtn = document.getElementById("sendBtn");
  const sendIcon = document.getElementById("sendIcon");
  const stopIcon = document.getElementById("stopIcon");

  // Application State
  let conversations = loadConversations();
  let activeChatId = conversations.length > 0 ? conversations[0].id : null;
  let isGenerating = false;
  let activeAbortController = null;

  // ========================================================================
  // Initialization
  // ========================================================================

  function init() {
    if (!activeChatId) {
      createNewChat({ switchImmediately: true, persistEmpty: false });
    }
    renderHistorySidebar();
    renderActiveChat();
    bindEvents();
    updateComposerState();
    checkBackendHealth();
  }

  async function checkBackendHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("Health check failed");
      const data = await res.json();

      if (modelBadge && data.model) {
        modelBadge.textContent = data.model;
      }

      if (data.configured) {
        statusDot?.classList.remove("warning");
        if (statusTitle) statusTitle.textContent = "Gemini Connected";
        if (statusSubtitle) statusSubtitle.textContent = data.model || "Ready";
      } else {
        statusDot?.classList.add("warning");
        if (statusTitle) statusTitle.textContent = "API Key Needed";
        if (statusSubtitle) statusSubtitle.textContent = "Add GEMINI_API_KEY in .env";
      }
    } catch {
      statusDot?.classList.add("warning");
      if (statusTitle) statusTitle.textContent = "Server Offline";
      if (statusSubtitle) statusSubtitle.textContent = "Run npm start to connect";
    }
  }

  function bindEvents() {
    // Sidebar controls
    openSidebarBtn.addEventListener("click", handleOpenSidebar);
    closeSidebarBtn.addEventListener("click", handleCloseSidebar);
    sidebarBackdrop.addEventListener("click", closeMobileSidebar);

    // New chat buttons
    newChatBtn.addEventListener("click", () => startFreshChat());
    mobileNewChatBtn.addEventListener("click", () => startFreshChat());

    // Prompt suggestion cards
    document.querySelectorAll(".suggestion-card").forEach((card) => {
      card.addEventListener("click", () => {
        const prompt = card.getAttribute("data-prompt");
        if (prompt && !isGenerating) {
          submitUserMessage(prompt);
        }
      });
    });

    // Message input auto-resize and keyboard shortcuts
    messageInput.addEventListener("input", () => {
      autoResizeTextarea();
      updateComposerState();
    });

    messageInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!isGenerating && messageInput.value.trim()) {
          chatForm.requestSubmit();
        }
      }
    });

    // Form submit / Stop generating
    chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      if (isGenerating) {
        stopGeneration();
        return;
      }
      const text = messageInput.value.trim();
      if (!text) return;
      submitUserMessage(text);
    });

    // Close mobile sidebar on Escape
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeMobileSidebar();
      }
    });
  }

  // ========================================================================
  // Sidebar & Responsive Drawer
  // ========================================================================

  function isMobileViewport() {
    return window.matchMedia("(max-width: 820px)").matches;
  }

  function handleOpenSidebar() {
    if (isMobileViewport()) {
      appShell.classList.add("mobile-sidebar-open");
    } else {
      appShell.classList.remove("sidebar-collapsed");
    }
  }

  function handleCloseSidebar() {
    if (isMobileViewport()) {
      closeMobileSidebar();
    } else {
      appShell.classList.add("sidebar-collapsed");
    }
  }

  function closeMobileSidebar() {
    appShell.classList.remove("mobile-sidebar-open");
  }

  // ========================================================================
  // Conversation State & Persistence
  // ========================================================================

  function loadConversations() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveConversations() {
    try {
      const nonEmpty = conversations.filter((c) => c.messages.length > 0);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nonEmpty));
    } catch {
      // Ignore storage quota errors in restricted environments
    }
  }

  function getActiveChat() {
    return conversations.find((c) => c.id === activeChatId) || null;
  }

  function createNewChat({ switchImmediately = true, persistEmpty = false } = {}) {
    const chat = {
      id: "chat_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      title: "New Chat",
      updatedAt: Date.now(),
      messages: [],
    };
    conversations.unshift(chat);
    if (switchImmediately) {
      activeChatId = chat.id;
    }
    if (persistEmpty) {
      saveConversations();
    }
    return chat;
  }

  function startFreshChat() {
    if (isGenerating) {
      stopGeneration();
    }

    const current = getActiveChat();
    if (current && current.messages.length === 0) {
      // Already on an empty chat; just focus input
      closeMobileSidebar();
      messageInput.focus();
      return;
    }

    createNewChat({ switchImmediately: true });
    renderHistorySidebar();
    renderActiveChat();
    closeMobileSidebar();
    messageInput.focus();
  }

  function switchToChat(chatId) {
    if (isGenerating) {
      stopGeneration();
    }
    activeChatId = chatId;
    renderHistorySidebar();
    renderActiveChat();
    closeMobileSidebar();
  }

  function deleteChat(chatId, event) {
    event.stopPropagation();
    if (isGenerating && activeChatId === chatId) {
      stopGeneration();
    }

    conversations = conversations.filter((c) => c.id !== chatId);

    if (activeChatId === chatId) {
      if (conversations.length > 0) {
        activeChatId = conversations[0].id;
      } else {
        createNewChat({ switchImmediately: true });
      }
    }

    saveConversations();
    renderHistorySidebar();
    renderActiveChat();
  }

  // ========================================================================
  // Rendering Sidebar & Chat View
  // ========================================================================

  function renderHistorySidebar() {
    chatHistoryList.innerHTML = "";
    const savedChats = conversations.filter((c) => c.messages.length > 0);

    if (savedChats.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "history-empty";
      emptyEl.textContent = "Your conversations will appear here.";
      chatHistoryList.appendChild(emptyEl);
      return;
    }

    savedChats.forEach((chat) => {
      const item = document.createElement("div");
      item.className = "history-item" + (chat.id === activeChatId ? " active" : "");
      item.setAttribute("role", "button");
      item.setAttribute("tabindex", "0");
      item.title = chat.title;

      item.innerHTML = `
        <span class="history-item-icon" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
          </svg>
        </span>
        <span class="history-item-title"></span>
        <button class="history-delete-btn" type="button" title="Delete chat" aria-label="Delete chat">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
            <path d="M10 11v6"></path>
            <path d="M14 11v6"></path>
          </svg>
        </button>
      `;

      item.querySelector(".history-item-title").textContent = chat.title;
      item.addEventListener("click", () => switchToChat(chat.id));
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          switchToChat(chat.id);
        }
      });
      item.querySelector(".history-delete-btn").addEventListener("click", (e) => deleteChat(chat.id, e));

      chatHistoryList.appendChild(item);
    });
  }

  function renderActiveChat() {
    const chat = getActiveChat();
    messagesList.innerHTML = "";

    if (!chat || chat.messages.length === 0) {
      welcomeScreen.classList.remove("hidden");
      messagesList.classList.add("hidden");
      return;
    }

    welcomeScreen.classList.add("hidden");
    messagesList.classList.remove("hidden");

    chat.messages.forEach((msg) => {
      const row = createMessageRow(msg.role, msg.content);
      messagesList.appendChild(row);
    });

    scrollToBottom(true);
  }

  function createMessageRow(role, content, { isTypingPlaceholder = false } = {}) {
    const row = document.createElement("div");
    row.className = `message-row ${role}`;

    if (role === "user") {
      row.innerHTML = `
        <div class="message-bubble-wrap">
          <div class="message-bubble"></div>
        </div>
      `;
      row.querySelector(".message-bubble").textContent = content;
      return row;
    }

    // AI message row
    row.innerHTML = `
      <div class="ai-avatar" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path d="M12 2L14.8 8.5L21.5 11.2L14.8 14L12 20.5L9.2 14L2.5 11.2L9.2 8.5L12 2Z" fill="currentColor" />
        </svg>
      </div>
      <div class="message-bubble-wrap">
        <div class="message-bubble">
          <div class="message-content"></div>
        </div>
        <div class="message-actions ${isTypingPlaceholder ? "hidden" : ""}">
          <button class="msg-action-btn copy-msg-btn" type="button" title="Copy response">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            <span>Copy</span>
          </button>
        </div>
      </div>
    `;

    const contentEl = row.querySelector(".message-content");
    if (isTypingPlaceholder) {
      contentEl.innerHTML = `
        <div class="typing-indicator" aria-label="AI is typing">
          <span class="typing-dot"></span>
          <span class="typing-dot"></span>
          <span class="typing-dot"></span>
        </div>
      `;
    } else {
      contentEl.innerHTML = formatAIContent(content);
      attachCodeCopyHandlers(contentEl);
    }

    const copyBtn = row.querySelector(".copy-msg-btn");
    copyBtn.addEventListener("click", () => {
      const textToCopy = row.dataset.rawText || content;
      copyTextToClipboard(textToCopy, copyBtn);
    });
    row.dataset.rawText = content;

    return row;
  }

  // ========================================================================
  // Sending Messages & Typing Animation
  // ========================================================================

  function submitUserMessage(rawText) {
    const text = rawText.trim();
    if (!text || isGenerating) return;

    let chat = getActiveChat();
    if (!chat) {
      chat = createNewChat({ switchImmediately: true });
    }

    // Auto-title chat from first user message
    if (chat.messages.length === 0) {
      chat.title = text.length > 36 ? text.slice(0, 36).trim() + "..." : text;
    }

    chat.messages.push({ role: "user", content: text });
    chat.updatedAt = Date.now();
    saveConversations();

    // Clear composer
    messageInput.value = "";
    autoResizeTextarea();
    updateComposerState();

    // Switch out of welcome screen if needed
    welcomeScreen.classList.add("hidden");
    messagesList.classList.remove("hidden");

    // Append user bubble
    messagesList.appendChild(createMessageRow("user", text));
    renderHistorySidebar();
    scrollToBottom(true);

    // Start Gemini streaming response
    streamGeminiResponse(chat);
  }

  async function streamGeminiResponse(chat) {
    setGeneratingState(true);
    activeAbortController = new AbortController();

    const aiRow = createMessageRow("ai", "", { isTypingPlaceholder: true });
    messagesList.appendChild(aiRow);
    scrollToBottom(true);

    const bubbleEl = aiRow.querySelector(".message-bubble");
    const contentEl = aiRow.querySelector(".message-content");
    const actionsEl = aiRow.querySelector(".message-actions");
    let accumulated = "";

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: chat.messages }),
        signal: activeAbortController.signal,
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `Request failed (${response.status})`);
      }

      if (!response.body) {
        throw new Error("Streaming is not supported by this browser.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let rafId = null;

      const scheduleRender = () => {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          contentEl.innerHTML =
            formatAIContent(accumulated) + '<span class="streaming-cursor"></span>';
          aiRow.dataset.rawText = accumulated;
          scrollToBottom(true);
        });
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() || "";

        for (const evt of events) {
          for (const line of evt.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const payload = JSON.parse(line.slice(6));

            if (payload.error) {
              if (rafId !== null) cancelAnimationFrame(rafId);
              throw new Error(payload.error);
            }

            if (payload.text) {
              accumulated += payload.text;
              scheduleRender();
            }
          }
        }
      }

      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }

      finalizeAIStream(chat, aiRow, contentEl, actionsEl, accumulated);
    } catch (err) {
      if (err.name === "AbortError") {
        finalizeStoppedStream(chat, aiRow, contentEl, actionsEl, accumulated);
        return;
      }

      setGeneratingState(false);
      activeAbortController = null;
      bubbleEl.classList.add("error");
      const msg = err?.message || "Could not reach Gemini API.";
      contentEl.innerHTML = formatAIContent(`**Error:** ${msg}`);
      aiRow.dataset.rawText = msg;
      actionsEl.classList.remove("hidden");
      scrollToBottom(false);
      messageInput.focus();
    }
  }

  function finalizeAIStream(chat, aiRow, contentEl, actionsEl, finalText) {
    setGeneratingState(false);
    activeAbortController = null;

    if (!finalText.trim()) {
      aiRow.remove();
      messageInput.focus();
      return;
    }

    contentEl.innerHTML = formatAIContent(finalText);
    attachCodeCopyHandlers(contentEl);
    aiRow.dataset.rawText = finalText;
    actionsEl.classList.remove("hidden");

    chat.messages.push({ role: "ai", content: finalText });
    chat.updatedAt = Date.now();
    saveConversations();

    scrollToBottom(false);
    messageInput.focus();
  }

  function finalizeStoppedStream(chat, aiRow, contentEl, actionsEl, partialText) {
    setGeneratingState(false);
    activeAbortController = null;

    const trimmed = partialText.trim();
    if (!trimmed) {
      aiRow.remove();
    } else {
      contentEl.innerHTML = formatAIContent(trimmed);
      attachCodeCopyHandlers(contentEl);
      aiRow.dataset.rawText = trimmed;
      actionsEl.classList.remove("hidden");
      chat.messages.push({ role: "ai", content: trimmed });
      chat.updatedAt = Date.now();
      saveConversations();
    }
    messageInput.focus();
  }

  function stopGeneration() {
    if (!isGenerating) return;
    if (activeAbortController) {
      activeAbortController.abort();
    } else {
      setGeneratingState(false);
    }
  }

  function setGeneratingState(generating) {
    isGenerating = generating;
    sendBtn.classList.toggle("generating", generating);
    sendIcon.classList.toggle("hidden", generating);
    stopIcon.classList.toggle("hidden", !generating);
    sendBtn.title = generating ? "Stop generating" : "Send message";
    sendBtn.setAttribute("aria-label", generating ? "Stop generating" : "Send message");
    updateComposerState();
  }

  // ========================================================================
  // Formatting & Utilities
  // ========================================================================

  function escapeHtml(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatInline(text) {
    let html = escapeHtml(text);
    // Inline code `...`
    html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    // Bold **...**
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    // Italic *...* (single asterisks not part of **)
    html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    return html;
  }

  function formatAIContent(rawText) {
    const codeBlocks = [];
    // Extract fenced code blocks first so their contents aren't altered
    const withPlaceholders = rawText.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = escapeHtml(lang || "code");
      const safeCode = escapeHtml(code.replace(/\n$/, ""));
      codeBlocks.push(
        `<div class="code-block-wrap">` +
          `<div class="code-block-header">` +
            `<span>${safeLang}</span>` +
            `<button class="code-copy-btn" type="button">Copy</button>` +
          `</div>` +
          `<pre><code>${safeCode}</code></pre>` +
        `</div>`
      );
      return `\n__CODE_BLOCK_${idx}__\n`;
    });

    const lines = withPlaceholders.split(/\r?\n/);
    const htmlParts = [];
    let paragraphLines = [];
    let listType = null;
    let listItems = [];

    const flushParagraph = () => {
      if (paragraphLines.length === 0) return;
      const joined = paragraphLines.map((l) => formatInline(l)).join("<br />");
      htmlParts.push(`<p>${joined}</p>`);
      paragraphLines = [];
    };

    const flushList = () => {
      if (!listType || listItems.length === 0) return;
      const itemsHtml = listItems.map((item) => `<li>${formatInline(item)}</li>`).join("");
      htmlParts.push(`<${listType}>${itemsHtml}</${listType}>`);
      listType = null;
      listItems = [];
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();

      if (!trimmed) {
        flushParagraph();
        flushList();
        continue;
      }

      const codeMatch = trimmed.match(/^__CODE_BLOCK_(\d+)__$/);
      if (codeMatch) {
        flushParagraph();
        flushList();
        htmlParts.push(codeBlocks[Number(codeMatch[1])]);
        continue;
      }

      if (/^([-*_])\1{2,}$/.test(trimmed)) {
        flushParagraph();
        flushList();
        htmlParts.push("<hr />");
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        flushList();
        const level = headingMatch[1].length;
        htmlParts.push(`<h${level}>${formatInline(headingMatch[2])}</h${level}>`);
        continue;
      }

      const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
      if (ulMatch) {
        flushParagraph();
        if (listType && listType !== "ul") flushList();
        listType = "ul";
        listItems.push(ulMatch[1]);
        continue;
      }

      const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
      if (olMatch) {
        flushParagraph();
        if (listType && listType !== "ol") flushList();
        listType = "ol";
        listItems.push(olMatch[1]);
        continue;
      }

      flushList();
      paragraphLines.push(rawLine);
    }

    flushParagraph();
    flushList();

    return htmlParts.join("");
  }

  function attachCodeCopyHandlers(container) {
    container.querySelectorAll(".code-copy-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const codeEl = btn.closest(".code-block-wrap")?.querySelector("pre code");
        if (codeEl) {
          copyTextToClipboard(codeEl.textContent || "", btn, "Copied!");
        }
      });
    });
  }

  function copyTextToClipboard(text, buttonEl, successLabel = "Copied") {
    const labelTarget = buttonEl.querySelector("span") || buttonEl;
    const originalText = labelTarget.textContent;

    const showCopied = () => {
      labelTarget.textContent = successLabel;
      setTimeout(() => {
        labelTarget.textContent = originalText;
      }, 1500);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(showCopied).catch(() => {});
    } else {
      const temp = document.createElement("textarea");
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      try {
        document.execCommand("copy");
        showCopied();
      } catch {
        // Ignore fallback copy failure
      }
      temp.remove();
    }
  }

  function autoResizeTextarea() {
    messageInput.style.height = "auto";
    messageInput.style.height = Math.min(messageInput.scrollHeight, 180) + "px";
  }

  function updateComposerState() {
    if (isGenerating) {
      sendBtn.disabled = false;
      return;
    }
    sendBtn.disabled = messageInput.value.trim().length === 0;
  }

  function scrollToBottom(immediate) {
    chatContainer.scrollTo({
      top: chatContainer.scrollHeight,
      behavior: immediate ? "auto" : "smooth",
    });
  }

  init();
})();
