/* ==========================================================================
   NovaChat — Frontend Chat Controller (Connected to Node.js + Gemini API)
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "novachat_conversations_v1";
  const MODEL_STORAGE_KEY = "novachat_model_v1";
  const PERSONA_STORAGE_KEY = "novachat_persona_v1";
  const THEME_STORAGE_KEY = "novachat_slide_theme_v1";
  const WEB_SEARCH_KEY = "novachat_websearch_v1";
  const GUEST_DISMISS_KEY = "novachat_guest_mode";
  const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024; // Keep well under Vercel's 4.5 MB body limit
  const MAX_DOC_BYTES = 2.5 * 1024 * 1024;
  const MAX_TEXT_BYTES = 100 * 1024;
  const MAX_ATTACHMENTS = 3;

  // DOM Elements
  const appShell = document.querySelector(".app-shell");
  const mainContent = document.querySelector(".main-content");
  const sidebarBackdrop = document.getElementById("sidebarBackdrop");
  const openSidebarBtn = document.getElementById("openSidebarBtn");
  const closeSidebarBtn = document.getElementById("closeSidebarBtn");
  const newChatBtn = document.getElementById("newChatBtn");
  const mobileNewChatBtn = document.getElementById("mobileNewChatBtn");
  const chatHistoryList = document.getElementById("chatHistoryList");

  const statusDot = document.getElementById("statusDot");
  const statusTitle = document.getElementById("statusTitle");
  const statusSubtitle = document.getElementById("statusSubtitle");
  const modelSelect = document.getElementById("modelSelect");
  const personaSelect = document.getElementById("personaSelect");
  const slideThemeSelect = document.getElementById("slideThemeSelect");
  const webSearchBtn = document.getElementById("webSearchBtn");
  const exportMenuBtn = document.getElementById("exportMenuBtn");
  const exportDropdown = document.getElementById("exportDropdown");
  const backupInput = document.getElementById("backupInput");

  const chatContainer = document.getElementById("chatContainer");
  const welcomeScreen = document.getElementById("welcomeScreen");
  const messagesList = document.getElementById("messagesList");

  const chatForm = document.getElementById("chatForm");
  const messageInput = document.getElementById("messageInput");
  const attachBtn = document.getElementById("attachBtn");
  const fileInput = document.getElementById("fileInput");
  const voiceBtn = document.getElementById("voiceBtn");
  const attachmentPreview = document.getElementById("attachmentPreview");
  const sendBtn = document.getElementById("sendBtn");
  const sendIcon = document.getElementById("sendIcon");
  const stopIcon = document.getElementById("stopIcon");

  const authSidebarName = document.getElementById("authSidebarName");
  const authSidebarSub = document.getElementById("authSidebarSub");
  const sidebarSignInBtn = document.getElementById("sidebarSignInBtn");
  const openAuthModalBtn = document.getElementById("openAuthModalBtn");
  const authHeaderUserPill = document.getElementById("authHeaderUserPill");
  const authHeaderAvatar = document.getElementById("authHeaderAvatar");
  const authHeaderInitials = document.getElementById("authHeaderInitials");
  const authHeaderName = document.getElementById("authHeaderName");
  const headerSignOutBtn = document.getElementById("headerSignOutBtn");
  const authModalBackdrop = document.getElementById("authModalBackdrop");
  const closeAuthModalBtn = document.getElementById("closeAuthModalBtn");
  const googleOAuthBtn = document.getElementById("googleOAuthBtn");
  const githubOAuthBtn = document.getElementById("githubOAuthBtn");
  const authOAuthHint = document.getElementById("authOAuthHint");
  const authTabLogin = document.getElementById("authTabLogin");
  const authTabRegister = document.getElementById("authTabRegister");
  const authEmailForm = document.getElementById("authEmailForm");
  const authNameWrap = document.getElementById("authNameWrap");
  const authNameInput = document.getElementById("authNameInput");
  const authEmailInput = document.getElementById("authEmailInput");
  const authPasswordInput = document.getElementById("authPasswordInput");
  const authFormError = document.getElementById("authFormError");
  const authSubmitBtn = document.getElementById("authSubmitBtn");
  const continueGuestBtn = document.getElementById("continueGuestBtn");

  // Application State
  let conversations = loadConversations();
  let activeChatId = conversations.length > 0 ? conversations[0].id : null;
  let selectedModel = loadPreference(MODEL_STORAGE_KEY, "gemini-flash-lite-latest");
  let selectedPersona = loadPreference(PERSONA_STORAGE_KEY, "general");
  let selectedSlideTheme = loadPreference(THEME_STORAGE_KEY, "dark");
  let webSearchEnabled = loadPreference(WEB_SEARCH_KEY, "false") === "true";
  let pendingAttachments = [];
  let isGenerating = false;
  let activeAbortController = null;
  let speechRecognition = null;
  let isRecordingVoice = false;
  let activeSpeakBtn = null;
  let currentUser = null;
  let activeDbMeta = { dbId: "", storageMode: "local-browser" };
  let dbSyncTimer = null;
  let dbSyncInFlight = null;
  let authProviders = { google: false, github: false, email: true };
  let authCallbacks = { google: "", github: "" };
  let authFormMode = "login";

  function getUserScope() {
    if (!currentUser || !currentUser.id) return "guest";
    return "u_" + String(currentUser.id).replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  function scopedKey(baseKey) {
    return `${baseKey}:${getUserScope()}`;
  }

  // ========================================================================
  // Initialization
  // ========================================================================

  function init() {
    if (modelSelect) modelSelect.value = selectedModel;
    if (personaSelect) personaSelect.value = selectedPersona;
    if (slideThemeSelect) slideThemeSelect.value = selectedSlideTheme;
    syncWebSearchButton();
    if (!activeChatId) {
      createNewChat({ switchImmediately: true, persistEmpty: false });
    }
    renderHistorySidebar();
    renderActiveChat();
    bindEvents();
    updateComposerState();
    checkBackendHealth();
    initAuth();

    window.addEventListener("pagehide", () => {
      if (dbSyncTimer) {
        void flushUserDbSync();
      }
    });

    if (!window.katex) {
      window.addEventListener(
        "load",
        () => {
          if (window.katex && getActiveChat()?.messages?.length) {
            renderActiveChat();
          }
        },
        { once: true }
      );
    }
  }

  function loadPreference(key, fallback) {
    try {
      const scoped = localStorage.getItem(scopedKey(key));
      if (scoped !== null) return scoped;
      // Only guest scope inherits legacy pre-isolation preferences
      if (getUserScope() === "guest") {
        return localStorage.getItem(key) || fallback;
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  function savePreference(key, value) {
    try {
      localStorage.setItem(scopedKey(key), String(value));
    } catch {
      // Ignore storage errors
    }
  }

  function getCurrentPreferencesPayload() {
    return {
      model: selectedModel,
      persona: selectedPersona,
      slideTheme: selectedSlideTheme,
      webSearch: webSearchEnabled,
    };
  }

  function applyPreferencesFromStorageOrDb(prefs = null) {
    if (prefs && typeof prefs === "object") {
      if (typeof prefs.model === "string" && prefs.model) {
        selectedModel = prefs.model;
        savePreference(MODEL_STORAGE_KEY, selectedModel);
      }
      if (typeof prefs.persona === "string" && prefs.persona) {
        selectedPersona = prefs.persona;
        savePreference(PERSONA_STORAGE_KEY, selectedPersona);
      }
      if (typeof prefs.slideTheme === "string" && prefs.slideTheme) {
        selectedSlideTheme = prefs.slideTheme;
        savePreference(THEME_STORAGE_KEY, selectedSlideTheme);
      }
      if (typeof prefs.webSearch === "boolean") {
        webSearchEnabled = prefs.webSearch;
        savePreference(WEB_SEARCH_KEY, webSearchEnabled);
      }
    } else {
      selectedModel = loadPreference(MODEL_STORAGE_KEY, "gemini-flash-lite-latest");
      selectedPersona = loadPreference(PERSONA_STORAGE_KEY, "general");
      selectedSlideTheme = loadPreference(THEME_STORAGE_KEY, "dark");
      webSearchEnabled = loadPreference(WEB_SEARCH_KEY, "false") === "true";
    }

    if (modelSelect) {
      const hasOption = Array.from(modelSelect.options).some((o) => o.value === selectedModel);
      if (hasOption) modelSelect.value = selectedModel;
    }
    if (personaSelect) {
      const hasOption = Array.from(personaSelect.options).some((o) => o.value === selectedPersona);
      if (hasOption) personaSelect.value = selectedPersona;
    }
    if (slideThemeSelect) {
      const hasOption = Array.from(slideThemeSelect.options).some((o) => o.value === selectedSlideTheme);
      if (hasOption) slideThemeSelect.value = selectedSlideTheme;
    }
    syncWebSearchButton();
    if (statusTitle?.textContent === "Gemini Connected" && statusSubtitle) {
      statusSubtitle.textContent = selectedModel;
    }
  }

  function saveSelectedModel(model) {
    selectedModel = model;
    savePreference(MODEL_STORAGE_KEY, model);
    scheduleUserDbSync();
  }

  function syncWebSearchButton() {
    if (!webSearchBtn) return;
    webSearchBtn.classList.toggle("active", webSearchEnabled);
    webSearchBtn.setAttribute("aria-pressed", String(webSearchEnabled));
  }

  async function checkBackendHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("Health check failed");
      const data = await res.json();

      if (modelSelect && Array.isArray(data.models) && data.models.length > 0) {
        const hasSaved = data.models.includes(selectedModel);
        const active = hasSaved ? selectedModel : data.model || data.models[0];
        saveSelectedModel(active);
        modelSelect.value = active;
      }

      if (data.configured) {
        statusDot?.classList.remove("warning");
        if (statusTitle) statusTitle.textContent = "Gemini Connected";
        if (statusSubtitle) statusSubtitle.textContent = selectedModel;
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

    // Model, persona, slide theme, and web search controls
    modelSelect?.addEventListener("change", () => {
      saveSelectedModel(modelSelect.value);
      if (statusTitle?.textContent === "Gemini Connected" && statusSubtitle) {
        statusSubtitle.textContent = selectedModel;
      }
    });

    personaSelect?.addEventListener("change", () => {
      selectedPersona = personaSelect.value;
      savePreference(PERSONA_STORAGE_KEY, selectedPersona);
      scheduleUserDbSync();
    });

    slideThemeSelect?.addEventListener("change", () => {
      selectedSlideTheme = slideThemeSelect.value;
      savePreference(THEME_STORAGE_KEY, selectedSlideTheme);
      scheduleUserDbSync();
    });

    webSearchBtn?.addEventListener("click", () => {
      webSearchEnabled = !webSearchEnabled;
      savePreference(WEB_SEARCH_KEY, webSearchEnabled);
      syncWebSearchButton();
      scheduleUserDbSync();
    });

    // Voice input button
    voiceBtn?.addEventListener("click", toggleVoiceInput);

    // Export & Backup dropdown menu
    exportMenuBtn?.addEventListener("click", (event) => {
      event.stopPropagation();
      const isHidden = exportDropdown?.classList.toggle("hidden");
      exportMenuBtn.setAttribute("aria-expanded", String(!isHidden));
    });

    exportDropdown?.querySelectorAll(".export-option").forEach((opt) => {
      opt.addEventListener("click", () => {
        const format = opt.getAttribute("data-format");
        const action = opt.getAttribute("data-action");
        exportDropdown.classList.add("hidden");
        exportMenuBtn?.setAttribute("aria-expanded", "false");
        if (format) {
          exportActiveChat(format);
        } else if (action === "backup") {
          exportBackupJson();
        } else if (action === "restore") {
          backupInput?.click();
        }
      });
    });

    backupInput?.addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      if (file) {
        importBackupJson(file);
        backupInput.value = "";
      }
    });

    document.addEventListener("click", (event) => {
      if (
        exportDropdown &&
        !exportDropdown.classList.contains("hidden") &&
        !event.target.closest(".export-menu-wrap")
      ) {
        exportDropdown.classList.add("hidden");
        exportMenuBtn?.setAttribute("aria-expanded", "false");
      }
    });

    // File / image upload
    attachBtn?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", (event) => {
      if (event.target.files?.length) {
        handleSelectedFiles(event.target.files);
        fileInput.value = "";
      }
    });

    // Paste image support
    messageInput.addEventListener("paste", (event) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const files = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        handleSelectedFiles(files);
      }
    });

    // Drag and drop file support
    if (mainContent) {
      mainContent.addEventListener("dragover", (event) => {
        event.preventDefault();
        mainContent.classList.add("drag-over");
      });
      mainContent.addEventListener("dragleave", (event) => {
        if (!mainContent.contains(event.relatedTarget)) {
          mainContent.classList.remove("drag-over");
        }
      });
      mainContent.addEventListener("drop", (event) => {
        event.preventDefault();
        mainContent.classList.remove("drag-over");
        if (event.dataTransfer?.files?.length) {
          handleSelectedFiles(event.dataTransfer.files);
        }
      });
    }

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
        if (!isGenerating && (messageInput.value.trim() || pendingAttachments.length > 0)) {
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
      if (!text && pendingAttachments.length === 0) return;
      submitUserMessage(text);
    });

    // Close mobile sidebar or auth modal on Escape
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeMobileSidebar();
        closeAuthModal();
      }
    });

    // Authentication modal, OAuth & email form
    openAuthModalBtn?.addEventListener("click", openAuthModal);
    sidebarSignInBtn?.addEventListener("click", () => {
      if (currentUser) {
        signOutUser();
      } else {
        openAuthModal();
      }
    });
    headerSignOutBtn?.addEventListener("click", signOutUser);
    closeAuthModalBtn?.addEventListener("click", closeAuthModal);
    authModalBackdrop?.addEventListener("click", (event) => {
      if (event.target === authModalBackdrop) {
        closeAuthModal();
      }
    });
    continueGuestBtn?.addEventListener("click", () => {
      try {
        sessionStorage.setItem(GUEST_DISMISS_KEY, "1");
      } catch {
        // Ignore storage restrictions
      }
      closeAuthModal();
    });

    googleOAuthBtn?.addEventListener("click", () => handleOAuthClick("google"));
    githubOAuthBtn?.addEventListener("click", () => handleOAuthClick("github"));

    authTabLogin?.addEventListener("click", () => setAuthFormMode("login"));
    authTabRegister?.addEventListener("click", () => setAuthFormMode("register"));
    authEmailForm?.addEventListener("submit", handleEmailAuthSubmit);
  }

  // ========================================================================
  // Authentication (Google OAuth, GitHub OAuth, Email/Password & Guest Mode)
  // ========================================================================

  function setAuthFormMode(mode) {
    authFormMode = mode === "register" ? "register" : "login";
    const isRegister = authFormMode === "register";
    authTabLogin?.classList.toggle("active", !isRegister);
    authTabRegister?.classList.toggle("active", isRegister);
    authTabLogin?.setAttribute("aria-selected", String(!isRegister));
    authTabRegister?.setAttribute("aria-selected", String(isRegister));
    authNameWrap?.classList.toggle("hidden", !isRegister);
    if (authPasswordInput) {
      authPasswordInput.setAttribute("autocomplete", isRegister ? "new-password" : "current-password");
    }
    if (authSubmitBtn) {
      authSubmitBtn.textContent = isRegister ? "Create Account" : "Sign In with Email";
    }
    hideAuthError();
  }

  function showAuthError(message) {
    if (!authFormError) return;
    authFormError.textContent = message;
    authFormError.classList.remove("hidden");
  }

  function hideAuthError() {
    if (!authFormError) return;
    authFormError.textContent = "";
    authFormError.classList.add("hidden");
  }

  function handleOAuthClick(provider) {
    if (provider === "google") {
      if (authProviders.google) {
        window.location.href = "/api/auth/google";
        return;
      }
      if (authOAuthHint) {
        const cb = authCallbacks.google || `${window.location.origin}/api/auth/google/callback`;
        authOAuthHint.innerHTML =
          `<strong>Google OAuth setup:</strong> Create a Web OAuth Client ID in Google Cloud Console with callback <code>${escapeHtml(cb)}</code>, add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> to <code>.env</code> / Vercel, and redeploy. Email login below already works!`;
        authOAuthHint.classList.remove("hidden");
      }
      return;
    }

    if (provider === "github") {
      if (authProviders.github) {
        window.location.href = "/api/auth/github";
        return;
      }
      if (authOAuthHint) {
        const cb = authCallbacks.github || `${window.location.origin}/api/auth/github/callback`;
        authOAuthHint.innerHTML =
          `<strong>GitHub OAuth setup:</strong> Register an OAuth App in GitHub Developer Settings with callback <code>${escapeHtml(cb)}</code>, add <code>GITHUB_CLIENT_ID</code> and <code>GITHUB_CLIENT_SECRET</code> to <code>.env</code> / Vercel, and redeploy. Email login below already works!`;
        authOAuthHint.classList.remove("hidden");
      }
    }
  }

  async function handleEmailAuthSubmit(event) {
    event.preventDefault();
    hideAuthError();

    const name = authNameInput?.value.trim() || "";
    const email = authEmailInput?.value.trim() || "";
    const password = authPasswordInput?.value || "";

    if (!email) {
      showAuthError("Please enter your email address.");
      return;
    }
    if (password.length < 6) {
      showAuthError("Password must be at least 6 characters.");
      return;
    }

    const endpoint = authFormMode === "register" ? "/api/auth/register" : "/api/auth/login";
    if (authSubmitBtn) {
      authSubmitBtn.disabled = true;
      authSubmitBtn.textContent = authFormMode === "register" ? "Creating..." : "Signing in...";
    }

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Authentication failed.");
      }
      currentUser = data.user || null;
      if (authPasswordInput) authPasswordInput.value = "";
      updateAuthUi();
      await activateUserWorkspace(data.db || null);
      closeAuthModal();
    } catch (err) {
      showAuthError(err?.message || "Could not sign in.");
    } finally {
      if (authSubmitBtn) {
        authSubmitBtn.disabled = false;
        authSubmitBtn.textContent =
          authFormMode === "register" ? "Create Account" : "Sign In with Email";
      }
    }
  }

  async function signOutUser() {
    if (isGenerating) {
      stopGeneration();
    }
    await flushUserDbSync();
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      // Ignore network error on logout
    }
    currentUser = null;
    activeDbMeta = { dbId: "", storageMode: "local-browser" };
    switchToLocalScopeWorkspace();
    updateAuthUi();
  }

  function updateAuthUi() {
    if (currentUser) {
      const displayName = currentUser.fullName || currentUser.email || "Signed-in User";
      const baseIdentity =
        currentUser.email ||
        (currentUser.provider === "google"
          ? "Signed in with Google"
          : currentUser.provider === "github"
            ? "Signed in with GitHub"
            : "Signed in");
      const dbTag = activeDbMeta.dbId ? `Private DB (${activeDbMeta.dbId})` : "Private DB";

      if (authSidebarName) authSidebarName.textContent = displayName;
      if (authSidebarSub) {
        authSidebarSub.textContent = `${baseIdentity} · ${dbTag}`;
        authSidebarSub.title = `${baseIdentity} — Isolated database (${activeDbMeta.storageMode || "active"})`;
      }
      if (sidebarSignInBtn) sidebarSignInBtn.textContent = "Sign Out";

      openAuthModalBtn?.classList.add("hidden");
      authHeaderUserPill?.classList.remove("hidden");
      if (authHeaderName) authHeaderName.textContent = displayName.split(" ")[0] || displayName;

      if (currentUser.imageUrl && authHeaderAvatar && authHeaderInitials) {
        authHeaderAvatar.src = currentUser.imageUrl;
        authHeaderAvatar.classList.remove("hidden");
        authHeaderInitials.classList.add("hidden");
      } else if (authHeaderAvatar && authHeaderInitials) {
        authHeaderAvatar.classList.add("hidden");
        authHeaderInitials.textContent = displayName.slice(0, 1).toUpperCase() || "U";
        authHeaderInitials.classList.remove("hidden");
      }
      return;
    }

    authHeaderUserPill?.classList.add("hidden");
    openAuthModalBtn?.classList.remove("hidden");

    if (authSidebarName) authSidebarName.textContent = "Guest Session";
    if (authSidebarSub) authSidebarSub.textContent = "Sign in with Google, GitHub or Email";
    if (sidebarSignInBtn) sidebarSignInBtn.textContent = "Sign In";
  }

  function openAuthModal() {
    if (!authModalBackdrop) return;
    hideAuthError();
    authOAuthHint?.classList.add("hidden");
    authModalBackdrop.classList.remove("hidden");
  }

  function closeAuthModal() {
    authModalBackdrop?.classList.add("hidden");
  }

  async function initAuth() {
    try {
      const url = new URL(window.location.href);
      const authError = url.searchParams.get("auth_error");
      if (authError) {
        url.searchParams.delete("auth_error");
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        openAuthModal();
        showAuthError(`Sign-in error: ${authError.replace(/_/g, " ")}.`);
      }

      const res = await fetch("/api/auth/config");
      if (res.ok) {
        const data = await res.json();
        authProviders = data.providers || authProviders;
        authCallbacks = data.callbacks || authCallbacks;
        currentUser = data.user || null;
        if (currentUser) {
          activeDbMeta = {
            dbId: currentUser.dbId || "",
            storageMode: data.storageMode || "cloud",
          };
        }
      }
    } catch (err) {
      console.warn("Auth config check skipped:", err?.message || err);
    } finally {
      updateAuthUi();
      if (currentUser) {
        await activateUserWorkspace(null);
        updateAuthUi();
      }
    }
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
      const raw = localStorage.getItem(scopedKey(STORAGE_KEY));
      if (raw !== null) {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      }
      // Legacy pre-isolation data belongs only to guest mode so new accounts start completely isolated
      if (getUserScope() === "guest") {
        const legacyRaw = localStorage.getItem(STORAGE_KEY);
        const parsed = legacyRaw ? JSON.parse(legacyRaw) : [];
        return Array.isArray(parsed) ? parsed : [];
      }
      return [];
    } catch {
      return [];
    }
  }

  function persistLocalConversations(list) {
    const nonEmpty = list.filter((c) => c.messages.length > 0);
    const key = scopedKey(STORAGE_KEY);
    try {
      localStorage.setItem(key, JSON.stringify(nonEmpty));
    } catch {
      // If images exceed localStorage quota, save text + attachment metadata without raw base64
      try {
        const compact = nonEmpty.map((chat) => ({
          ...chat,
          messages: chat.messages.map((msg) => ({
            ...msg,
            attachments: Array.isArray(msg.attachments)
              ? msg.attachments.map((att) =>
                  att.kind === "image" ? { kind: "image-ref", name: att.name, mimeType: att.mimeType } : att
                )
              : undefined,
          })),
        }));
        localStorage.setItem(key, JSON.stringify(compact));
      } catch {
        // Ignore remaining storage quota errors
      }
    }
  }

  function scheduleUserDbSync(immediate = false) {
    if (!currentUser || !currentUser.id) return;
    if (dbSyncTimer) {
      clearTimeout(dbSyncTimer);
      dbSyncTimer = null;
    }
    if (immediate) {
      void flushUserDbSync();
      return;
    }
    dbSyncTimer = setTimeout(() => {
      dbSyncTimer = null;
      void flushUserDbSync();
    }, 350);
  }

  async function flushUserDbSync() {
    if (!currentUser || !currentUser.id) return;
    if (dbSyncTimer) {
      clearTimeout(dbSyncTimer);
      dbSyncTimer = null;
    }
    const payload = {
      conversations: conversations.filter((c) => c.messages.length > 0),
      preferences: getCurrentPreferencesPayload(),
    };
    const reqPromise = fetch("/api/user-db", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (data?.dbId) {
          activeDbMeta = {
            dbId: data.dbId,
            storageMode: data.storageMode || activeDbMeta.storageMode,
          };
        }
      })
      .catch((err) => {
        console.warn("User DB sync deferred:", err?.message || err);
      });

    dbSyncInFlight = reqPromise;
    await reqPromise;
    if (dbSyncInFlight === reqPromise) {
      dbSyncInFlight = null;
    }
  }

  function switchToLocalScopeWorkspace() {
    conversations = loadConversations();
    activeChatId = conversations.length > 0 ? conversations[0].id : null;
    if (!activeChatId) {
      createNewChat({ switchImmediately: true, persistEmpty: false });
    }
    applyPreferencesFromStorageOrDb(null);
    renderHistorySidebar();
    renderActiveChat();
  }

  async function activateUserWorkspace(preloadedDb = null) {
    if (!currentUser || !currentUser.id) {
      switchToLocalScopeWorkspace();
      return;
    }

    // Switch immediately to this user's isolated local cache while syncing server DB
    switchToLocalScopeWorkspace();

    let db = preloadedDb;
    if (!db) {
      try {
        const res = await fetch("/api/user-db");
        if (res.ok) {
          db = await res.json();
        }
      } catch (err) {
        console.warn("Could not fetch user database:", err?.message || err);
      }
    }

    if (!db || typeof db !== "object") return;
    activeDbMeta = {
      dbId: db.dbId || currentUser.dbId || "",
      storageMode: db.storageMode || activeDbMeta.storageMode,
    };

    const serverChats = Array.isArray(db.conversations) ? db.conversations : [];
    const localChats = loadConversations().filter((c) => c.messages.length > 0);
    if (serverChats.length > 0 || localChats.length === 0) {
      conversations = [...serverChats];
      persistLocalConversations(conversations);
    } else {
      // Push local cached chats for this same user if server DB is empty
      conversations = [...localChats];
      scheduleUserDbSync(true);
    }

    activeChatId = conversations.length > 0 ? conversations[0].id : null;
    if (!activeChatId) {
      createNewChat({ switchImmediately: true, persistEmpty: false });
    }
    applyPreferencesFromStorageOrDb(db.preferences || null);
    renderHistorySidebar();
    renderActiveChat();
    updateAuthUi();
  }

  function saveConversations() {
    persistLocalConversations(conversations);
    scheduleUserDbSync();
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
    updateExportButton();

    if (!chat || chat.messages.length === 0) {
      welcomeScreen.classList.remove("hidden");
      messagesList.classList.add("hidden");
      return;
    }

    welcomeScreen.classList.add("hidden");
    messagesList.classList.remove("hidden");

    chat.messages.forEach((msg, index) => {
      const prevUserMsg =
        msg.role === "ai" && index > 0 && chat.messages[index - 1]?.role === "user"
          ? chat.messages[index - 1]
          : null;
      const prevFormat = getLastAiPreferredFormat(chat, index);
      const hasPrevImages = Boolean(
        prevUserMsg?.attachments?.some((att) => att.kind === "image")
      );
      const rowImages = msg.role === "ai" ? collectImagesForAiMessage(chat, index) : [];
      const row = createMessageRow(msg.role, msg.content, {
        attachments: msg.attachments,
        images: rowImages,
        sources: msg.sources || [],
        msgIndex: index,
        preferredFormat:
          msg.preferredFormat ||
          detectRequestedDocFormat(prevUserMsg?.content, prevFormat, hasPrevImages),
      });
      messagesList.appendChild(row);
    });

    scrollToBottom(true);
  }

  function updateExportButton() {
    const chat = getActiveChat();
    const hasMessages = Boolean(chat && chat.messages.length > 0);
    if (exportMenuBtn) {
      exportMenuBtn.disabled = false;
    }
    exportDropdown?.querySelectorAll(".export-option[data-format]").forEach((opt) => {
      opt.disabled = !hasMessages;
    });
    const backupOpt = exportDropdown?.querySelector('.export-option[data-action="backup"]');
    if (backupOpt) {
      backupOpt.disabled = !conversations.some((c) => c.messages.length > 0);
    }
  }

  function getLastAiPreferredFormat(chat, beforeIndex = Infinity) {
    if (!chat || !Array.isArray(chat.messages)) return null;
    const limit = Math.min(beforeIndex, chat.messages.length);
    for (let i = limit - 1; i >= 0; i -= 1) {
      const msg = chat.messages[i];
      if (msg.role === "ai" && msg.preferredFormat) {
        return msg.preferredFormat;
      }
      if (msg.role === "ai" && i > 0 && chat.messages[i - 1]?.role === "user") {
        const inferred = detectRequestedDocFormat(chat.messages[i - 1].content);
        if (inferred) return inferred;
      }
    }
    return null;
  }

  function collectImagesForAiMessage(chat, aiMsgIndex) {
    if (!chat || !Array.isArray(chat.messages)) return [];
    const limit = Math.min(aiMsgIndex, chat.messages.length);
    const turnImages = [];

    for (let i = limit - 1; i >= 0; i -= 1) {
      const msg = chat.messages[i];
      if (msg.role !== "user") break;
      const imgs = (msg.attachments || []).filter(
        (att) => att && att.kind === "image" && att.data && att.mimeType
      );
      if (imgs.length > 0) {
        turnImages.unshift(...imgs);
      }
    }
    if (turnImages.length > 0) return turnImages;

    const prevUserText =
      limit > 0 && chat.messages[limit - 1]?.role === "user"
        ? String(chat.messages[limit - 1].content || "")
        : "";
    const aiText = aiMsgIndex < chat.messages.length ? String(chat.messages[aiMsgIndex]?.content || "") : "";
    const mentionsPhoto =
      /\b(photo|image|pic|picture|diagram|screenshot|figure|chart)\b/i.test(prevUserText) ||
      /!\[[^\]]*\]\((?:attachment|image):\d+\)/i.test(aiText);

    if (!mentionsPhoto) return [];

    for (let i = limit - 1; i >= 0; i -= 1) {
      const msg = chat.messages[i];
      if (msg.role !== "user") continue;
      const imgs = (msg.attachments || []).filter(
        (att) => att && att.kind === "image" && att.data && att.mimeType
      );
      if (imgs.length > 0) return imgs;
    }
    return [];
  }

  function collectAllChatImages(chat) {
    if (!chat || !Array.isArray(chat.messages)) return [];
    const all = [];
    for (const msg of chat.messages) {
      if (msg.role !== "user" || !Array.isArray(msg.attachments)) continue;
      for (const att of msg.attachments) {
        if (att && att.kind === "image" && att.data && att.mimeType) {
          all.push(att);
        }
      }
    }
    return all;
  }

  function getRowImages(row) {
    const chat = getActiveChat();
    if (!chat) return [];
    const idxStr = row?.dataset?.msgIndex;
    if (idxStr !== undefined && idxStr !== "") {
      return collectImagesForAiMessage(chat, Number(idxStr));
    }
    return collectAllChatImages(chat);
  }

  function detectRequestedDocFormat(promptText, fallbackFormat = null, hasImageAttachment = false) {
    const p = String(promptText || "").toLowerCase();
    if (/\b(pptx|powerpoint|ppt|slide\s*deck|slides|presentation)\b/.test(p)) return "pptx";
    if (
      /\b(docx|word\s*doc|word\s*document|ms\s*word|word\s*file|given\s+doc|this\s+doc|the\s+doc|in\s+(?:the\s+)?doc|to\s+(?:the\s+)?doc|into\s+(?:the\s+)?doc|as\s+(?:a\s+)?doc|\.doc)\b/.test(
        p
      )
    ) {
      return "docx";
    }
    if (/\bpdf\b/.test(p)) return "pdf";

    if (
      /\b(doc|document|file)\b/.test(p) &&
      /\b(add|insert|include|put|embed|attach|update|edit|give|create|make|generate|export|download|send|with)\b/.test(
        p
      )
    ) {
      return fallbackFormat || "docx";
    }

    if (
      fallbackFormat &&
      hasImageAttachment &&
      /\b(add|insert|include|put|embed|attach|update|this|photo|image|pic|picture)\b/.test(p)
    ) {
      return fallbackFormat;
    }

    return null;
  }

  function getDocFormatMeta(format) {
    if (format === "docx") return { badge: "DOCX", label: "Word Document (.docx)" };
    if (format === "pptx") return { badge: "PPTX", label: "PowerPoint Deck (.pptx)" };
    if (format === "pdf") return { badge: "PDF", label: "PDF Document (.pdf)" };
    return null;
  }

  function extractDocTitle(rawText, fallbackTitle) {
    const match = String(rawText || "").match(/^#\s+(.+)$/m);
    if (match?.[1]) {
      return match[1].replace(/\*\*|`/g, "").trim();
    }
    return fallbackTitle || "NovaChat Document";
  }

  function renderDocFileCard(row, format, title, rawText) {
    const bubble = row.querySelector(".message-bubble");
    if (!bubble || !format) return null;
    bubble.querySelector(".doc-file-card")?.remove();

    const meta = getDocFormatMeta(format);
    if (!meta) return null;

    const docTitle = extractDocTitle(rawText, title);
    const filename = `${slugifyTitle(docTitle)}.${format}`;

    const card = document.createElement("div");
    card.className = "doc-file-card";
    card.innerHTML = `
      <div class="doc-file-info">
        <span class="doc-file-badge">${meta.badge}</span>
        <div class="doc-file-meta">
          <span class="doc-file-name"></span>
          <span class="doc-file-type">${meta.label}</span>
        </div>
      </div>
      <button class="doc-file-download-btn" type="button">
        <span>Download .${format}</span>
      </button>
    `;

    card.querySelector(".doc-file-name").textContent = filename;
    const dlBtn = card.querySelector(".doc-file-download-btn");
    dlBtn.addEventListener("click", () => {
      downloadGeneratedDocument(
        format,
        docTitle,
        row.dataset.rawText || rawText,
        dlBtn,
        getRowImages(row)
      );
    });

    bubble.insertBefore(card, bubble.firstChild);
    return dlBtn;
  }

  function buildChatMarkdown(chat) {
    const lines = [`# ${chat.title || "NovaChat Conversation"}`, ""];
    for (const msg of chat.messages) {
      const speaker = msg.role === "user" ? "You" : "Nova AI";
      lines.push(`## ${speaker}`);
      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const names = msg.attachments.map((a) => `\`${a.name}\``).join(", ");
        lines.push(`*Attachments: ${names}*`, "");
      }
      if (msg.content) {
        lines.push(msg.content);
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  async function exportActiveChat(format = "md") {
    const chat = getActiveChat();
    if (!chat || chat.messages.length === 0) return;

    const markdown = buildChatMarkdown(chat);
    if (format === "md") {
      const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
      triggerBlobDownload(blob, `${slugifyTitle(chat.title)}.md`);
      return;
    }

    await downloadGeneratedDocument(
      format,
      chat.title || "NovaChat Conversation",
      markdown,
      exportMenuBtn,
      collectAllChatImages(chat)
    );
  }

  function slugifyTitle(title) {
    return (
      String(title || "novachat")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "novachat"
    );
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function downloadGeneratedDocument(format, title, content, buttonEl, images = []) {
    const labelTarget = buttonEl?.querySelector("span") || buttonEl;
    const originalText = labelTarget ? labelTarget.textContent : "";
    if (buttonEl) buttonEl.disabled = true;
    if (labelTarget) labelTarget.textContent = "Generating...";

    const exportImages = (Array.isArray(images) ? images : [])
      .filter((img) => img && img.data && img.mimeType)
      .map((img) => ({
        name: img.name || "",
        mimeType: img.mimeType,
        data: img.data,
      }));

    try {
      const response = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          format,
          title,
          content,
          images: exportImages,
          theme: selectedSlideTheme,
        }),
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `Export failed (${response.status})`);
      }

      const blob = await response.blob();
      triggerBlobDownload(blob, `${slugifyTitle(title)}.${format}`);
      if (labelTarget) {
        labelTarget.textContent = "Saved!";
        setTimeout(() => {
          labelTarget.textContent = originalText;
        }, 1600);
      }
    } catch (err) {
      alert(err?.message || `Could not export ${format.toUpperCase()} file.`);
      if (labelTarget) labelTarget.textContent = originalText;
    } finally {
      if (buttonEl) {
        buttonEl.disabled = false;
        if (buttonEl === exportMenuBtn) updateExportButton();
      }
    }
  }

  function renderGroundingSources(row, sources = []) {
    const bubble = row.querySelector(".message-bubble");
    if (!bubble) return;
    bubble.querySelector(".grounding-sources")?.remove();
    if (!Array.isArray(sources) || sources.length === 0) return;

    const wrap = document.createElement("div");
    wrap.className = "grounding-sources";
    const label = document.createElement("span");
    label.className = "grounding-label";
    label.textContent = "Sources:";
    wrap.appendChild(label);

    for (const src of sources) {
      if (!src || !src.uri) continue;
      const a = document.createElement("a");
      a.className = "grounding-source-pill";
      a.href = src.uri;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = src.title || src.uri;
      a.title = src.uri;
      wrap.appendChild(a);
    }

    bubble.appendChild(wrap);
  }

  function createMessageRow(
    role,
    content,
    {
      isTypingPlaceholder = false,
      attachments = [],
      images = [],
      sources = [],
      msgIndex = null,
      preferredFormat = null,
    } = {}
  ) {
    const row = document.createElement("div");
    row.className = `message-row ${role}`;
    if (msgIndex !== null && msgIndex !== undefined) {
      row.dataset.msgIndex = String(msgIndex);
    }

    if (role === "user") {
      row.innerHTML = `
        <div class="message-bubble-wrap">
          <div class="message-bubble"></div>
          <div class="user-msg-actions">
            <button class="msg-action-btn edit-msg-btn" type="button" title="Edit and re-send">
              <span>Edit</span>
            </button>
          </div>
        </div>
      `;
      const bubble = row.querySelector(".message-bubble");
      if (Array.isArray(attachments) && attachments.length > 0) {
        const attWrap = document.createElement("div");
        attWrap.className = "message-attachments";
        for (const att of attachments) {
          if (att.kind === "image" && att.data && att.mimeType) {
            const img = document.createElement("img");
            img.className = "message-att-img";
            img.src = `data:${att.mimeType};base64,${att.data}`;
            img.alt = att.name || "Uploaded image";
            attWrap.appendChild(img);
          } else {
            const badge = document.createElement("span");
            badge.className = "message-att-file";
            badge.textContent = `📎 ${att.name || "file"}`;
            attWrap.appendChild(badge);
          }
        }
        bubble.appendChild(attWrap);
      }
      if (content) {
        const textNode = document.createElement("div");
        textNode.textContent = content;
        bubble.appendChild(textNode);
      }
      row.querySelector(".edit-msg-btn")?.addEventListener("click", () => {
        const idx = Number(row.dataset.msgIndex);
        if (!Number.isNaN(idx)) editUserMessage(idx);
      });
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
          <button class="msg-action-btn speak-msg-btn" type="button" title="Read response aloud">
            <span>Listen</span>
          </button>
          <button class="msg-action-btn regen-msg-btn" type="button" title="Regenerate response">
            <span>Regenerate</span>
          </button>
          <button class="msg-action-btn doc-export-btn ${preferredFormat === "docx" ? "primary-doc" : ""}" type="button" data-format="docx" title="Download as Word (.docx)">
            <span>${preferredFormat === "docx" ? "Download Word (.docx)" : "Word"}</span>
          </button>
          <button class="msg-action-btn doc-export-btn ${preferredFormat === "pptx" ? "primary-doc" : ""}" type="button" data-format="pptx" title="Download as PowerPoint (.pptx)">
            <span>${preferredFormat === "pptx" ? "Download PPT (.pptx)" : "PPT"}</span>
          </button>
          <button class="msg-action-btn doc-export-btn ${preferredFormat === "pdf" ? "primary-doc" : ""}" type="button" data-format="pdf" title="Download as PDF (.pdf)">
            <span>${preferredFormat === "pdf" ? "Download PDF (.pdf)" : "PDF"}</span>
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
      contentEl.innerHTML = formatAIContent(content, images);
      attachCodeCopyHandlers(contentEl);
      if (sources.length > 0) {
        renderGroundingSources(row, sources);
      }
      if (preferredFormat) {
        renderDocFileCard(row, preferredFormat, getActiveChat()?.title, content);
      }
    }

    const copyBtn = row.querySelector(".copy-msg-btn");
    copyBtn.addEventListener("click", () => {
      const textToCopy = row.dataset.rawText || content;
      copyTextToClipboard(textToCopy, copyBtn);
    });

    const speakBtn = row.querySelector(".speak-msg-btn");
    speakBtn?.addEventListener("click", () => {
      toggleSpeakMessage(speakBtn, row.dataset.rawText || content);
    });

    const regenBtn = row.querySelector(".regen-msg-btn");
    regenBtn?.addEventListener("click", () => {
      const idx = Number(row.dataset.msgIndex);
      if (!Number.isNaN(idx)) regenerateAiMessage(idx);
    });

    row.querySelectorAll(".doc-export-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const format = btn.getAttribute("data-format");
        const rawText = row.dataset.rawText || content;
        const chatTitle = getActiveChat()?.title || "NovaChat Document";
        if (format && rawText.trim()) {
          downloadGeneratedDocument(format, chatTitle, rawText, btn, getRowImages(row));
        }
      });
    });

    row.dataset.rawText = content;

    return row;
  }

  // ========================================================================
  // Attachments (Images & Code/Text Files)
  // ========================================================================

  async function handleSelectedFiles(fileList) {
    for (const file of Array.from(fileList)) {
      if (pendingAttachments.length >= MAX_ATTACHMENTS) {
        alert(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
        break;
      }

      const lowerName = (file.name || "").toLowerCase();
      const isPdf = file.type === "application/pdf" || lowerName.endsWith(".pdf");
      const isDocx =
        lowerName.endsWith(".docx") ||
        file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

      if (file.type.startsWith("image/")) {
        const normalized = await normalizeImageAttachment(file);
        if (!normalized) {
          alert(`Could not read "${file.name}". Please choose a PNG or JPEG image under 2.5 MB.`);
          continue;
        }
        pendingAttachments.push(normalized);
      } else if (isPdf) {
        if (file.size > MAX_DOC_BYTES) {
          alert(`"${file.name}" is too large. Please keep PDF files under 2.5 MB.`);
          continue;
        }
        const base64 = await readFileAsBase64(file);
        pendingAttachments.push({
          kind: "pdf",
          name: file.name || "document.pdf",
          mimeType: "application/pdf",
          data: base64,
        });
      } else if (isDocx) {
        if (file.size > MAX_DOC_BYTES) {
          alert(`"${file.name}" is too large. Please keep Word (.docx) files under 2.5 MB.`);
          continue;
        }
        try {
          const base64 = await readFileAsBase64(file);
          const parseRes = await fetch("/api/parse-file", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: file.name, data: base64 }),
          });
          const parsed = await parseRes.json();
          if (!parseRes.ok) {
            throw new Error(parsed.error || "Could not read Word file.");
          }
          pendingAttachments.push({
            kind: "text",
            name: file.name,
            mimeType: "text/plain",
            text: parsed.text,
          });
        } catch (err) {
          alert(err?.message || `Could not extract text from "${file.name}".`);
        }
      } else {
        if (file.size > MAX_TEXT_BYTES) {
          alert(`"${file.name}" is too large. Please keep text/code files under 100 KB.`);
          continue;
        }
        const text = await file.text();
        pendingAttachments.push({
          kind: "text",
          name: file.name,
          mimeType: file.type || "text/plain",
          text,
        });
      }
    }

    renderAttachmentPreview();
    updateComposerState();
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const commaIdx = result.indexOf(",");
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  function normalizeImageAttachment(file) {
    return new Promise((resolve) => {
      const isDirectFormat = file.type === "image/png" || file.type === "image/jpeg";
      if (isDirectFormat && file.size <= 900 * 1024) {
        readFileAsBase64(file)
          .then((data) =>
            resolve({
              kind: "image",
              name: file.name || "image.png",
              mimeType: file.type,
              data,
            })
          )
          .catch(() => resolve(null));
        return;
      }

      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 1600;
          let width = img.naturalWidth || 800;
          let height = img.naturalHeight || 600;
          if (width > maxDim || height > maxDim) {
            const scale = Math.min(maxDim / width, maxDim / height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
          }

          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);

          // Export as JPEG for wide compatibility across docx, pptxgenjs, and pdfkit
          let dataUrl = canvas.toDataURL("image/jpeg", 0.86);
          if (dataUrl.length > MAX_IMAGE_BYTES * 1.4) {
            dataUrl = canvas.toDataURL("image/jpeg", 0.7);
          }
          const commaIdx = dataUrl.indexOf(",");
          const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
          resolve({
            kind: "image",
            name: (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg",
            mimeType: "image/jpeg",
            data: base64,
          });
        } catch {
          if (isDirectFormat && file.size <= MAX_IMAGE_BYTES) {
            readFileAsBase64(file)
              .then((data) =>
                resolve({
                  kind: "image",
                  name: file.name || "image.png",
                  mimeType: file.type,
                  data,
                })
              )
              .catch(() => resolve(null));
          } else {
            resolve(null);
          }
        } finally {
          URL.revokeObjectURL(objectUrl);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        if (isDirectFormat && file.size <= MAX_IMAGE_BYTES) {
          readFileAsBase64(file)
            .then((data) =>
              resolve({
                kind: "image",
                name: file.name || "image.png",
                mimeType: file.type,
                data,
              })
            )
            .catch(() => resolve(null));
        } else {
          resolve(null);
        }
      };
      img.src = objectUrl;
    });
  }

  function renderAttachmentPreview() {
    if (!attachmentPreview) return;
    attachmentPreview.innerHTML = "";

    if (pendingAttachments.length === 0) {
      attachmentPreview.classList.add("hidden");
      return;
    }

    attachmentPreview.classList.remove("hidden");
    pendingAttachments.forEach((att, index) => {
      const chip = document.createElement("div");
      chip.className = "attachment-chip";

      if (att.kind === "image") {
        const img = document.createElement("img");
        img.className = "attachment-thumb";
        img.src = `data:${att.mimeType};base64,${att.data}`;
        img.alt = att.name;
        chip.appendChild(img);
      }

      const nameEl = document.createElement("span");
      nameEl.className = "attachment-name";
      nameEl.textContent = att.name;
      chip.appendChild(nameEl);

      const removeBtn = document.createElement("button");
      removeBtn.className = "attachment-remove";
      removeBtn.type = "button";
      removeBtn.title = "Remove attachment";
      removeBtn.setAttribute("aria-label", `Remove ${att.name}`);
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        pendingAttachments.splice(index, 1);
        renderAttachmentPreview();
        updateComposerState();
      });
      chip.appendChild(removeBtn);

      attachmentPreview.appendChild(chip);
    });
  }

  // ========================================================================
  // Sending Messages & Typing Animation
  // ========================================================================

  function submitUserMessage(rawText) {
    const text = rawText.trim();
    const attachments = pendingAttachments.slice();
    if ((!text && attachments.length === 0) || isGenerating) return;

    let chat = getActiveChat();
    if (!chat) {
      chat = createNewChat({ switchImmediately: true });
    }

    // Auto-title chat from first user message or attachment
    if (chat.messages.length === 0) {
      const seed = text || attachments[0]?.name || "New Chat";
      chat.title = seed.length > 36 ? seed.slice(0, 36).trim() + "..." : seed;
    }

    chat.messages.push({
      role: "user",
      content: text,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    chat.updatedAt = Date.now();
    saveConversations();

    // Clear composer & attachments
    messageInput.value = "";
    pendingAttachments = [];
    renderAttachmentPreview();
    autoResizeTextarea();
    updateComposerState();
    updateExportButton();

    // Switch out of welcome screen if needed
    welcomeScreen.classList.add("hidden");
    messagesList.classList.remove("hidden");

    // Append user bubble
    const userMsgIdx = chat.messages.length - 1;
    messagesList.appendChild(createMessageRow("user", text, { attachments, msgIndex: userMsgIdx }));
    renderHistorySidebar();
    scrollToBottom(true);

    // Start Gemini streaming response
    const prevFormat = getLastAiPreferredFormat(chat, chat.messages.length - 1);
    const hasImageAtt = attachments.some((att) => att.kind === "image");
    streamGeminiResponse(chat, detectRequestedDocFormat(text, prevFormat, hasImageAtt));
  }

  async function streamGeminiResponse(chat, preferredFormat = null) {
    setGeneratingState(true);
    activeAbortController = new AbortController();

    const turnImages = collectImagesForAiMessage(chat, chat.messages.length);
    const aiRow = createMessageRow("ai", "", {
      isTypingPlaceholder: true,
      images: turnImages,
      preferredFormat,
    });
    messagesList.appendChild(aiRow);
    scrollToBottom(true);

    const bubbleEl = aiRow.querySelector(".message-bubble");
    const contentEl = aiRow.querySelector(".message-content");
    const actionsEl = aiRow.querySelector(".message-actions");
    let accumulated = "";
    let sources = [];

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: selectedModel,
          persona: selectedPersona,
          webSearch: webSearchEnabled,
          messages: chat.messages,
        }),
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
            formatAIContent(accumulated, turnImages) + '<span class="streaming-cursor"></span>';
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

            if (Array.isArray(payload.sources)) {
              sources = payload.sources;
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

      finalizeAIStream(chat, aiRow, contentEl, actionsEl, accumulated, preferredFormat, sources);
    } catch (err) {
      if (err.name === "AbortError") {
        finalizeStoppedStream(chat, aiRow, contentEl, actionsEl, accumulated, preferredFormat);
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

  function finalizeAIStream(
    chat,
    aiRow,
    contentEl,
    actionsEl,
    finalText,
    preferredFormat = null,
    sources = []
  ) {
    setGeneratingState(false);
    activeAbortController = null;

    if (!finalText.trim()) {
      aiRow.remove();
      messageInput.focus();
      return;
    }

    const msgIndex = chat.messages.length;
    chat.messages.push({
      role: "ai",
      content: finalText,
      ...(preferredFormat ? { preferredFormat } : {}),
      ...(sources.length > 0 ? { sources } : {}),
    });
    const rowImages = collectImagesForAiMessage(chat, msgIndex);
    aiRow.dataset.msgIndex = String(msgIndex);

    contentEl.innerHTML = formatAIContent(finalText, rowImages);
    attachCodeCopyHandlers(contentEl);
    if (sources.length > 0) {
      renderGroundingSources(aiRow, sources);
    }
    aiRow.dataset.rawText = finalText;
    actionsEl.classList.remove("hidden");

    chat.updatedAt = Date.now();
    saveConversations();

    if (preferredFormat) {
      const docTitle = extractDocTitle(finalText, chat.title);
      const cardBtn = renderDocFileCard(aiRow, preferredFormat, docTitle, finalText);
      // Automatically download the requested Word/PPT/PDF file right when ready
      downloadGeneratedDocument(preferredFormat, docTitle, finalText, cardBtn, rowImages);
    }

    scrollToBottom(false);
    messageInput.focus();
  }

  function finalizeStoppedStream(chat, aiRow, contentEl, actionsEl, partialText, preferredFormat = null) {
    setGeneratingState(false);
    activeAbortController = null;

    const trimmed = partialText.trim();
    if (!trimmed) {
      aiRow.remove();
    } else {
      const msgIndex = chat.messages.length;
      chat.messages.push({
        role: "ai",
        content: trimmed,
        ...(preferredFormat ? { preferredFormat } : {}),
      });
      const rowImages = collectImagesForAiMessage(chat, msgIndex);
      aiRow.dataset.msgIndex = String(msgIndex);

      contentEl.innerHTML = formatAIContent(trimmed, rowImages);
      attachCodeCopyHandlers(contentEl);
      aiRow.dataset.rawText = trimmed;
      actionsEl.classList.remove("hidden");
      chat.updatedAt = Date.now();
      saveConversations();
      if (preferredFormat) {
        renderDocFileCard(aiRow, preferredFormat, chat.title, trimmed);
      }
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

  function renderLatexExpr(expr, displayMode) {
    const clean = String(expr || "").trim();
    if (!clean) return "";
    if (window.katex && typeof window.katex.renderToString === "function") {
      try {
        return window.katex.renderToString(clean, {
          displayMode,
          throwOnError: false,
          strict: false,
          trust: false,
        });
      } catch {
        // Fall through to escaped fallback
      }
    }
    return displayMode
      ? `<pre class="math-fallback">${escapeHtml(clean)}</pre>`
      : `<code>${escapeHtml(clean)}</code>`;
  }

  function formatInline(text, inlineCodes = [], mathInlines = []) {
    let html = escapeHtml(text);
    // Restore protected inline code spans after escaping
    html = html.replace(/%%INLCODE(\d+)%%/g, (_, idx) => inlineCodes[Number(idx)] || "");
    // Inline code `...`
    html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    // Bold **...**
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    // Italic *...* (single asterisks not part of **)
    html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    // Restore KaTeX-rendered inline math last so markdown never alters LaTeX symbols
    html = html.replace(/%%MATHINL(\d+)%%/g, (_, idx) => mathInlines[Number(idx)] || "");
    return html;
  }

  function formatAIContent(rawText, images = []) {
    const codeBlocks = [];
    const inlineCodes = [];
    const mathBlocks = [];
    const mathInlines = [];
    const imageBlocks = [];

    // 1. Extract fenced code blocks first so their contents aren't altered
    const withCodePlaceholders = rawText.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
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

    // 2. Protect inline backtick code spans before LaTeX math extraction
    const withInlineCodeProtected = withCodePlaceholders.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code class="inline-code">${escapeHtml(code)}</code>`);
      return `%%INLCODE${idx}%%`;
    });

    // 3. Extract display math blocks ($$...$$ and \[...\]) before Markdown parsing
    const withDisplayMath = withInlineCodeProtected.replace(
      /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g,
      (_, d1, d2) => {
        const expr = d1 !== undefined ? d1 : d2;
        const idx = mathBlocks.length;
        mathBlocks.push(`<div class="math-block">${renderLatexExpr(expr, true)}</div>`);
        return `\n__MATH_BLOCK_${idx}__\n`;
      }
    );

    // 4. Extract inline math ($...$ and \(...\)) before Markdown escapes _ or * or \
    const withInlineMath = withDisplayMath.replace(
      /\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g,
      (full, p1, p2) => {
        const expr = p1 !== undefined ? p1 : p2;
        const trimmedExpr = String(expr || "").trim();
        if (!trimmedExpr || (p2 !== undefined && /^\d[\d,.\s]*$/.test(trimmedExpr))) {
          return full;
        }
        const idx = mathInlines.length;
        mathInlines.push(`<span class="math-inline">${renderLatexExpr(trimmedExpr, false)}</span>`);
        return `%%MATHINL${idx}%%`;
      }
    );

    const withPlaceholders = withInlineMath.replace(
      /!\[([^\]]*)\]\((?:attachment|image):(\d+)\)/gi,
      (_, caption, num) => {
        const idx = imageBlocks.length;
        const img = Array.isArray(images) ? images[Number(num) - 1] : null;
        const safeCap = escapeHtml(caption.trim() || img?.name || `Attached image ${num}`);
        if (img && img.data && img.mimeType) {
          imageBlocks.push(
            `<figure class="ai-inline-figure">` +
              `<img src="data:${escapeHtml(img.mimeType)};base64,${img.data}" alt="${safeCap}" />` +
              (caption.trim() ? `<figcaption>${safeCap}</figcaption>` : "") +
            `</figure>`
          );
        } else {
          imageBlocks.push(`<p class="ai-inline-figure-fallback">[Image: ${safeCap}]</p>`);
        }
        return `\n__IMG_BLOCK_${idx}__\n`;
      }
    );

    const lines = withPlaceholders.split(/\r?\n/);
    const htmlParts = [];
    let paragraphLines = [];
    let listType = null;
    let listItems = [];
    let tableLines = [];

    const renderInline = (lineText) => formatInline(lineText, inlineCodes, mathInlines);

    const flushParagraph = () => {
      if (paragraphLines.length === 0) return;
      const joined = paragraphLines.map((l) => renderInline(l)).join("<br />");
      htmlParts.push(`<p>${joined}</p>`);
      paragraphLines = [];
    };

    const flushList = () => {
      if (!listType || listItems.length === 0) return;
      const itemsHtml = listItems.map((item) => `<li>${renderInline(item)}</li>`).join("");
      htmlParts.push(`<${listType}>${itemsHtml}</${listType}>`);
      listType = null;
      listItems = [];
    };

    const flushTable = () => {
      if (tableLines.length === 0) return;
      const raw = tableLines.slice();
      tableLines = [];

      const isSep = (l) => /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(l.trim());
      const parseRow = (l) => {
        let s = l.trim();
        if (s.startsWith("|")) s = s.slice(1);
        if (s.endsWith("|")) s = s.slice(0, -1);
        return s.split("|").map((c) => c.trim());
      };

      const sepIdx = raw.findIndex(isSep);
      const parsed = raw.filter((l) => !isSep(l)).map(parseRow);
      if (parsed.length === 0) return;

      const cols = Math.max(...parsed.map((r) => r.length), 1);
      const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] || "");
      const headers = sepIdx > 0 ? pad(parsed[0]) : [];
      const bodyRows = parsed.slice(sepIdx > 0 ? 1 : 0).map(pad);

      let html = '<div class="ai-table-wrap"><table class="ai-table">';
      if (headers.length > 0) {
        html +=
          "<thead><tr>" +
          headers.map((h) => `<th>${renderInline(h)}</th>`).join("") +
          "</tr></thead>";
      }
      if (bodyRows.length > 0) {
        html +=
          "<tbody>" +
          bodyRows
            .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
            .join("") +
          "</tbody>";
      }
      html += "</table></div>";
      htmlParts.push(html);
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();

      if (!trimmed) {
        flushParagraph();
        flushList();
        flushTable();
        continue;
      }

      if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
        flushParagraph();
        flushList();
        tableLines.push(trimmed);
        continue;
      }

      flushTable();

      const codeMatch = trimmed.match(/^__CODE_BLOCK_(\d+)__$/);
      if (codeMatch) {
        flushParagraph();
        flushList();
        htmlParts.push(codeBlocks[Number(codeMatch[1])]);
        continue;
      }

      const mathMatch = trimmed.match(/^__MATH_BLOCK_(\d+)__$/);
      if (mathMatch) {
        flushParagraph();
        flushList();
        htmlParts.push(mathBlocks[Number(mathMatch[1])]);
        continue;
      }

      const imgMatch = trimmed.match(/^__IMG_BLOCK_(\d+)__$/);
      if (imgMatch) {
        flushParagraph();
        flushList();
        htmlParts.push(imageBlocks[Number(imgMatch[1])]);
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
        htmlParts.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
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
    flushTable();

    return htmlParts.join("");
  }

  function editUserMessage(msgIndex) {
    if (isGenerating) return;
    const chat = getActiveChat();
    if (!chat || !chat.messages[msgIndex] || chat.messages[msgIndex].role !== "user") return;
    const target = chat.messages[msgIndex];
    messageInput.value = target.content || "";
    if (Array.isArray(target.attachments)) {
      pendingAttachments = target.attachments.filter(
        (a) => a && (a.data || a.text)
      );
      renderAttachmentPreview();
    }
    chat.messages = chat.messages.slice(0, msgIndex);
    chat.updatedAt = Date.now();
    saveConversations();
    renderActiveChat();
    autoResizeTextarea();
    updateComposerState();
    messageInput.focus();
  }

  function regenerateAiMessage(msgIndex) {
    if (isGenerating) return;
    const chat = getActiveChat();
    if (!chat || !chat.messages[msgIndex] || chat.messages[msgIndex].role !== "ai") return;
    const prevUser = msgIndex > 0 ? chat.messages[msgIndex - 1] : null;
    const prevFormat = getLastAiPreferredFormat(chat, msgIndex - 1);
    const hasImg = Boolean(prevUser?.attachments?.some((a) => a.kind === "image"));
    const preferredFormat =
      chat.messages[msgIndex].preferredFormat ||
      detectRequestedDocFormat(prevUser?.content, prevFormat, hasImg);

    chat.messages = chat.messages.slice(0, msgIndex);
    chat.updatedAt = Date.now();
    saveConversations();
    renderActiveChat();
    streamGeminiResponse(chat, preferredFormat);
  }

  function toggleVoiceInput() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      alert("Voice input requires a browser with Web Speech API support (Chrome, Edge, or Safari).");
      return;
    }

    if (isRecordingVoice && speechRecognition) {
      speechRecognition.stop();
      return;
    }

    speechRecognition = new SpeechRec();
    speechRecognition.lang = "en-US";
    speechRecognition.interimResults = false;
    speechRecognition.continuous = false;

    const baseText = messageInput.value ? messageInput.value + " " : "";
    speechRecognition.onstart = () => {
      isRecordingVoice = true;
      voiceBtn?.classList.add("recording");
    };
    speechRecognition.onresult = (event) => {
      const transcript = Array.from(event.results || [])
        .map((r) => r[0]?.transcript || "")
        .join(" ")
        .trim();
      if (transcript) {
        messageInput.value = baseText + transcript;
        autoResizeTextarea();
        updateComposerState();
      }
    };
    speechRecognition.onerror = () => {
      isRecordingVoice = false;
      voiceBtn?.classList.remove("recording");
    };
    speechRecognition.onend = () => {
      isRecordingVoice = false;
      voiceBtn?.classList.remove("recording");
      messageInput.focus();
    };
    speechRecognition.start();
  }

  function toggleSpeakMessage(buttonEl, rawText) {
    if (!("speechSynthesis" in window)) {
      alert("Read aloud is not supported in this browser.");
      return;
    }

    const label = buttonEl.querySelector("span") || buttonEl;
    const wasSame = activeSpeakBtn === buttonEl && window.speechSynthesis.speaking;
    window.speechSynthesis.cancel();
    if (activeSpeakBtn) {
      activeSpeakBtn.classList.remove("speaking");
      const prevLbl = activeSpeakBtn.querySelector("span") || activeSpeakBtn;
      prevLbl.textContent = "Listen";
      activeSpeakBtn = null;
    }
    if (wasSame) return;

    const plainText = String(rawText || "")
      .replace(/```[\s\S]*?```/g, " code block ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/[#*`|>]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!plainText) return;

    const utter = new SpeechSynthesisUtterance(plainText);
    activeSpeakBtn = buttonEl;
    buttonEl.classList.add("speaking");
    label.textContent = "Stop";

    const reset = () => {
      buttonEl.classList.remove("speaking");
      label.textContent = "Listen";
      if (activeSpeakBtn === buttonEl) activeSpeakBtn = null;
    };
    utter.onend = reset;
    utter.onerror = reset;
    window.speechSynthesis.speak(utter);
  }

  function exportBackupJson() {
    const nonEmpty = conversations.filter((c) => c.messages.length > 0);
    const payload = {
      app: "NovaChat",
      version: 1,
      exportedAt: new Date().toISOString(),
      conversations: nonEmpty,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const dateTag = new Date().toISOString().slice(0, 10);
    triggerBlobDownload(blob, `novachat-backup-${dateTag}.json`);
  }

  async function importBackupJson(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed?.conversations;
      if (!Array.isArray(list)) {
        throw new Error("Invalid backup format.");
      }

      const existingIds = new Set(conversations.map((c) => c.id));
      let added = 0;
      for (const chat of list) {
        if (!chat || typeof chat !== "object" || !Array.isArray(chat.messages)) continue;
        const id = chat.id && !existingIds.has(chat.id)
          ? chat.id
          : "chat_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        existingIds.add(id);
        conversations.push({
          id,
          title: chat.title || "Imported Chat",
          updatedAt: Number(chat.updatedAt) || Date.now(),
          messages: chat.messages,
        });
        added += 1;
      }

      conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (added > 0 && conversations[0]) {
        activeChatId = conversations[0].id;
      }
      saveConversations();
      renderHistorySidebar();
      renderActiveChat();
      alert(`Restored ${added} conversation${added === 1 ? "" : "s"}.`);
    } catch (err) {
      alert(err?.message || "Could not read backup JSON file.");
    }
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
    sendBtn.disabled = messageInput.value.trim().length === 0 && pendingAttachments.length === 0;
  }

  function scrollToBottom(immediate) {
    chatContainer.scrollTo({
      top: chatContainer.scrollHeight,
      behavior: immediate ? "auto" : "smooth",
    });
  }

  init();
})();
