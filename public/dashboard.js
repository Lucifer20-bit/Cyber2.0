const $ = (selector) => document.querySelector(selector);
const authView = $("#auth-view");
const appView = $("#app-view");
const authForm = $("#auth-form");
const sessionList = $("#session-list");
const video = $("#screen-video");
const placeholder = $("#video-placeholder");
const monitorPeers = new Map();
let latestLink = "";
let toastTimer;

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  if (response.status === 204) return null;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result;
}

function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove("show"), 2800);
}

function setAuthMode(configured) {
  $("#auth-mode").textContent = configured ? "DASHBOARD ACCESS" : "FIRST-TIME SETUP";
  $("#auth-heading").textContent = configured ? "Welcome back" : "Secure your dashboard";
  $("#auth-description").textContent = configured
    ? "Sign in to manage secure support sessions."
    : "Create a strong dashboard password. It is stored locally as a salted hash.";
  $("#password-label").textContent = configured ? "Dashboard password" : "Create dashboard password";
  $("#password").autocomplete = configured ? "current-password" : "new-password";
  $("#auth-submit").innerHTML = configured ? "Sign in <span>→</span>" : "Create secure account <span>→</span>";
}

async function initialize() {
  try {
    const status = await api("/api/auth/status");
    if (!status.authenticated) {
      setAuthMode(status.configured);
      authView.classList.remove("hidden");
      return;
    }
    authView.classList.add("hidden");
    appView.classList.remove("hidden");
    document.body.classList.add("app-mode");
    applyReferenceLayout();
    window.addEventListener("resize", () => { if (!appView.classList.contains("hidden")) applyReferenceLayout(); });
    $("#logout").classList.remove("hidden");
    await refreshSessions();
    setInterval(() => refreshSessions().catch(() => {}), 2500);
  } catch (error) {
    authView.classList.remove("hidden");
    $("#auth-error").textContent = error.message;
  }
}

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#auth-submit");
  const password = $("#password").value;
  submit.disabled = true;
  $("#auth-error").textContent = "";
  try {
    const status = await api("/api/auth/status");
    await api(status.configured ? "/api/auth/login" : "/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ password })
    });
    authForm.reset();
    await initialize();
  } catch (error) {
    $("#auth-error").textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

$("#logout").addEventListener("click", async () => {
  try { await api("/api/auth/logout", { method: "POST" }); } catch { /* Continue to sign-in. */ }
  for (const id of monitorPeers.keys()) closeMonitor(id, false);
  appView.classList.add("hidden");
  document.body.classList.remove("app-mode");
  $("#logout").classList.add("hidden");
  authView.classList.remove("hidden");
  setAuthMode(true);
});

$("#create-session").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ label: "Device owner" }) });
    latestLink = created.link;
    $("#link-value").textContent = latestLink;
    $("#new-link").classList.remove("hidden");
    toast("A private invite link is ready to share.");
    await refreshSessions();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});

$("#copy-link").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(latestLink);
    $("#copy-link").textContent = "Copied";
    setTimeout(() => { $("#copy-link").textContent = "Copy link"; }, 1800);
  } catch { toast("Clipboard access is unavailable. Select and copy the link above."); }
});

sessionList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const id = button.dataset.id;
  if (button.dataset.action === "stop") {
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      closeMonitor(id, true);
      toast("The screen-sharing session has been ended.");
      await refreshSessions();
    } catch (error) { toast(error.message); }
  } else if (button.dataset.action === "view") {
    const session = monitorPeers.get(id)?.session;
    if (session) startMonitor(session).catch((error) => toast(error.message));
  }
});

function statusText(item) {
  if (item.status === "ended") return "Ended";
  if (item.deviceConnected && item.status === "connected") return "Screen sharing · Live";
  if (item.deviceConnected && item.status === "consented") return "Owner approved · Connecting";
  if (item.deviceConnected && item.status === "connecting") return "Connecting securely";
  if (item.deviceConnected) return "Owner is on the invite page";
  if (Date.now() > item.expiresAt) return "Expired";
  return "Invite sent · Waiting for owner";
}

function renderSessions(items) {
  const active = items.filter((item) => item.status !== "ended" && item.expiresAt > Date.now());
  $("#active-count").textContent = active.length;
  $("#device-count").textContent = active.filter((item) => item.deviceConnected).length;
  if (!items.length) {
    sessionList.innerHTML = '<div class="empty-state"><span class="empty-icon">◎</span><strong>No sessions yet</strong><span>Create a secure invite when you are ready to help a device owner.</span></div>';
    return;
  }
  sessionList.replaceChildren(...items.map((item) => {
    const row = document.createElement("div");
    row.className = "session-row";
    const info = document.createElement("div");
    info.className = "session-info";
    const icon = document.createElement("span");
    icon.className = "device-icon";
    icon.textContent = "▣";
    const details = document.createElement("div");
    const name = document.createElement("div");
    name.className = "session-name";
    name.textContent = item.label || "Device owner";
    const status = document.createElement("div");
    status.className = "session-status";
    status.innerHTML = item.deviceConnected ? '<i class="status-dot"></i>' : "";
    status.append(document.createTextNode(statusText(item)));
    details.append(name, status);
    info.append(icon, details);
    const actions = document.createElement("div");
    actions.className = "session-actions";
    if (item.status !== "ended" && item.expiresAt > Date.now()) {
      const view = document.createElement("button");
      view.type = "button";
      view.className = "mini-button";
      view.dataset.action = "view";
      view.dataset.id = item.id;
      view.textContent = monitorPeers.has(item.id) ? "Open preview" : "Connect preview";
      actions.append(view);
      const stop = document.createElement("button");
      stop.type = "button";
      stop.className = "mini-button danger";
      stop.dataset.action = "stop";
      stop.dataset.id = item.id;
      stop.textContent = "End";
      actions.append(stop);
    }
    row.append(info, actions);
    if (item.status !== "ended" && item.expiresAt > Date.now()) {
      const monitor = monitorPeers.get(item.id);
      if (monitor) monitor.session = item;
      if (item.status === "consented" || item.status === "connecting" || item.status === "connected") {
        startMonitor(item).catch(() => {});
      }
    } else if (monitorPeers.has(item.id)) closeMonitor(item.id, false);
    return row;
  }));
}

async function refreshSessions() {
  const items = await api("/api/sessions");
  renderSessions(items);
}

async function startMonitor(item) {
  if (monitorPeers.has(item.id)) return;
  const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  const state = { peer, session: item, candidateCursor: 0, closed: false };
  monitorPeers.set(item.id, state);
  peer.ontrack = (event) => {
    video.srcObject = event.streams[0];
    video.classList.remove("hidden");
    placeholder.classList.add("hidden");
    $("#viewer-meta").classList.remove("hidden");
    $("#viewer-device").textContent = item.label || "Device owner";
    $("#viewer-badge").classList.add("is-live");
    $("#viewer-badge").innerHTML = "<i></i> LIVE";
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "connected") {
      setConnectedStatus(item.id).catch(() => {});
      $("#viewer-badge").classList.add("is-live");
      $("#viewer-badge").innerHTML = "<i></i> LIVE";
    } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
      closeMonitor(item.id, false);
    }
  };
  peer.onicecandidate = (event) => {
    if (event.candidate) api(`/api/sessions/${encodeURIComponent(item.id)}/ice`, {
      method: "POST", body: JSON.stringify({ candidate: event.candidate })
    }).catch(() => {});
  };
  try {
    const offerResult = await api(`/api/sessions/${encodeURIComponent(item.id)}/offer`);
    if (!offerResult.offer) {
      monitorPeers.delete(item.id);
      peer.close();
      return;
    }
    await peer.setRemoteDescription(offerResult.offer);
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    await api(`/api/sessions/${encodeURIComponent(item.id)}/answer`, {
      method: "POST", body: JSON.stringify({ answer: peer.localDescription })
    });
    await consumeCandidates(item.id, state);
    state.candidateTimer = setInterval(() => consumeCandidates(item.id, state).catch(() => {}), 800);
  } catch (error) {
    closeMonitor(item.id, false);
    if (error.message !== "Session has ended.") throw error;
  }
}

async function consumeCandidates(id, state) {
  if (state.closed || !state.peer.remoteDescription) return;
  const result = await api(`/api/sessions/${encodeURIComponent(id)}/ice?after=${state.candidateCursor}`);
  for (const entry of result.candidates) {
    state.candidateCursor = Math.max(state.candidateCursor, entry.sequence);
    try { await state.peer.addIceCandidate(entry.candidate); } catch { /* Candidate can arrive after peer teardown. */ }
  }
}

async function setConnectedStatus(id) {
  await api(`/api/sessions/${encodeURIComponent(id)}/connected`, { method: "POST", body: "{}" });
}

function closeMonitor(id, clearVideo) {
  const state = monitorPeers.get(id);
  if (state) {
    state.closed = true;
    clearInterval(state.candidateTimer);
    state.peer.onconnectionstatechange = null;
    state.peer.close();
    monitorPeers.delete(id);
  }
  if (clearVideo || !monitorPeers.size) {
    video.srcObject = null;
    video.classList.add("hidden");
    placeholder.classList.remove("hidden");
    $("#viewer-meta").classList.add("hidden");
    $("#viewer-badge").classList.remove("is-live");
    $("#viewer-badge").innerHTML = "<i></i> WAITING";
  }
}

function applyReferenceLayout() {
  document.body.classList.add("app-mode");
  const shell = document.querySelector(".shell");
  const topbar = document.querySelector(".topbar");
  if (shell) { shell.style.width = "100%"; shell.style.maxWidth = "none"; shell.style.padding = "0"; }
  if (topbar) topbar.style.display = "none";
  appView.style.height = "100vh";
  appView.style.display = "grid";
  appView.style.gridTemplateColumns = innerWidth <= 480 ? "1fr" : ((innerWidth <= 760 ? 210 : 250) + "px minmax(0, 1fr)");
  appView.style.gridTemplateRows = "1fr";
  const sidebar = appView.querySelector(".sidebar");
  if (sidebar) {
    sidebar.style.display = innerWidth <= 480 ? "none" : "flex";
    sidebar.style.width = innerWidth <= 760 ? "210px" : "250px";
    sidebar.style.height = "100vh";
  }
  const main = appView.querySelector(".app-main");
  if (main) { main.style.gridColumn = "2"; main.style.height = "100vh"; main.style.minWidth = "0"; main.style.overflow = "hidden"; }
  const summary = appView.querySelector(".summary-grid");
  if (summary) summary.style.gridTemplateColumns = innerWidth <= 760 ? "repeat(2, 1fr)" : "repeat(4, 1fr)";
  const workspace = appView.querySelector(".workspace-grid");
  if (workspace) workspace.style.gridTemplateColumns = innerWidth <= 760 ? "minmax(0, 1fr) 250px" : "minmax(0, 1fr) 310px";
}

initialize();
