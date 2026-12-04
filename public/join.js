const token = window.location.pathname.split("/").filter(Boolean).at(-1);
const consent = document.querySelector("#consent");
const startButton = document.querySelector("#start-share");
const endButton = document.querySelector("#end-share");
const statusText = document.querySelector("#join-status");
const preview = document.querySelector("#local-preview");
let peer;
let stream;
let stopped = false;
let answerCursor = false;
let candidateCursor = 0;
let pollTimer;

async function api(suffix, options = {}) {
  const response = await fetch(`/api/signal/${encodeURIComponent(token)}/${suffix}`, {
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  if (response.status === 204) return null;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The secure session could not be reached.");
  return result;
}

consent.addEventListener("change", () => {
  startButton.disabled = !consent.checked || Boolean(peer);
  if (consent.checked) statusText.textContent = "Consent noted. Your browser will ask you to select and approve a screen.";
});

startButton.addEventListener("click", async () => {
  if (!consent.checked || peer) return;
  startButton.disabled = true;
  statusText.textContent = "Waiting for your browser's screen-sharing approval…";
  try {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error("Screen sharing needs a supported browser and a secure HTTPS page (localhost is supported for testing).");
    }
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    preview.srcObject = stream;
    preview.classList.add("visible");
    stream.getVideoTracks()[0].addEventListener("ended", () => stopSharing(true), { once: true });
    peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
    for (const track of stream.getTracks()) peer.addTrack(track, stream);
    peer.onicecandidate = (event) => {
      if (event.candidate) api("ice", {
        method: "POST", body: JSON.stringify({ candidate: event.candidate })
      }).catch(() => {});
    };
    peer.onconnectionstatechange = () => {
      if (peer?.connectionState === "connected") statusText.textContent = "Screen sharing is live. You can stop at any time.";
      if (peer?.connectionState === "failed") stopSharing(true, "The secure connection failed. Please end this session and ask the operator for a new invite.");
    };
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await api("offer", { method: "POST", body: JSON.stringify({ consent: true, offer: peer.localDescription }) });
    endButton.classList.remove("hidden");
    statusText.textContent = "Your screen is selected. Connecting securely to the dashboard…";
    pollTimer = setInterval(checkSignals, 800);
    await checkSignals();
  } catch (error) {
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
    peer?.close();
    peer = null;
    preview.srcObject = null;
    preview.classList.remove("visible");
    startButton.disabled = !consent.checked;
    statusText.textContent = error.name === "NotAllowedError"
      ? "Screen sharing was not approved. Nothing is being shared. You can try again if you choose."
      : error.message;
  }
});

async function checkSignals() {
  if (stopped || !peer) return;
  try {
    const [answerResult, iceResult, state] = await Promise.all([
      api("answer"),
      api(`ice?after=${candidateCursor}`),
      api("state")
    ]);
    if (state.status === "ended") throw new Error("The support operator ended this session.");
    if (!answerCursor && answerResult.answer) {
      answerCursor = true;
      await peer.setRemoteDescription(answerResult.answer);
    }
    for (const entry of iceResult.candidates) {
      candidateCursor = Math.max(candidateCursor, entry.sequence);
      if (peer.remoteDescription) {
        try { await peer.addIceCandidate(entry.candidate); } catch { /* Ignore stale candidates after a connection closes. */ }
      }
    }
  } catch (error) {
    if (error.message.includes("expired") || error.message.includes("ended") || error.message.includes("closed")) {
      stopSharing(true, error.message);
    } else {
      statusText.textContent = "Reconnecting to the support dashboard…";
    }
  }
}

endButton.addEventListener("click", () => stopSharing(true, "You ended screen sharing. No more screen content is being sent."));

function stopSharing(notifyServer, message = "Screen sharing has ended.") {
  if (stopped) return;
  stopped = true;
  clearInterval(pollTimer);
  if (notifyServer && token) {
    const payload = new Blob(["{}"], { type: "application/json" });
    navigator.sendBeacon(`/api/signal/${encodeURIComponent(token)}/stop`, payload);
  }
  if (stream) for (const track of stream.getTracks()) track.stop();
  stream = null;
  if (peer) peer.close();
  peer = null;
  preview.srcObject = null;
  preview.classList.remove("visible");
  endButton.classList.add("hidden");
  startButton.classList.add("hidden");
  consent.disabled = true;
  statusText.textContent = message;
}

window.addEventListener("pagehide", () => {
  if (peer && !stopped && token) {
    navigator.sendBeacon(`/api/signal/${encodeURIComponent(token)}/stop`, new Blob(["{}"], { type: "application/json" }));
  }
});

api("state").then(() => {
  statusText.textContent = "Invite is valid. Review the sharing details above.";
}).catch((error) => {
  startButton.disabled = true;
  consent.disabled = true;
  statusText.textContent = error.message;
});
