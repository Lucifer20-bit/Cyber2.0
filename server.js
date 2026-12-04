require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const session = require("express-session");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const APP_ORIGIN = process.env.APP_ORIGIN;
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = path.join(__dirname, "data");
const ADMIN_FILE = path.join(DATA_DIR, "admin.json");
const DEMO_REQUESTS_FILE = path.join(DATA_DIR, "demo-requests.jsonl");
const sessions = new Map();
const loginAttempts = new Map();
const WAITING_TTL_MS = 10 * 60 * 1000;
const ACTIVE_TTL_MS = 60 * 60 * 1000;

const localHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
let PUBLIC_ORIGIN = `http://127.0.0.1:${PORT}`;
if (APP_ORIGIN) {
    let parsedOrigin;
    try {
        parsedOrigin = new URL(APP_ORIGIN);
    } catch {
        throw new Error("APP_ORIGIN must be a valid HTTPS origin.");
    }
    const localHttpOrigin = parsedOrigin.protocol === "http:" && localHosts.has(parsedOrigin.hostname);
    if ((parsedOrigin.protocol !== "https:" && !localHttpOrigin) || parsedOrigin.username || parsedOrigin.password || parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) {
        throw new Error("APP_ORIGIN must be an HTTPS origin (HTTP is allowed only for localhost), without a path.");
    }
    PUBLIC_ORIGIN = parsedOrigin.origin;
} else if (!localHosts.has(HOST)) {
    throw new Error("Set APP_ORIGIN to your HTTPS dashboard origin before binding beyond loopback.");
}

if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);

let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET && process.env.NODE_ENV !== "production") {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const secretPath = path.join(DATA_DIR, "session-secret");
    try {
        SESSION_SECRET = fs.readFileSync(secretPath, "utf8").trim();
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        SESSION_SECRET = crypto.randomBytes(48).toString("hex");
        try {
            fs.writeFileSync(secretPath, SESSION_SECRET, { flag: "wx", mode: 0o600 });
        } catch (writeError) {
            if (writeError.code !== "EEXIST") throw writeError;
            SESSION_SECRET = fs.readFileSync(secretPath, "utf8").trim();
        }
    }
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error("A secure SESSION_SECRET (at least 32 characters) is required.");
}

app.disable("x-powered-by");
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            ...helmet.contentSecurityPolicy.getDefaultDirectives(),
            "connect-src": ["'self'", "stun:"],
            "media-src": ["'self'", "blob:"],
            "img-src": ["'self'", "data:", "https://images.unsplash.com"],
            "frame-ancestors": ["'none'"]
        }
    },
    referrerPolicy: { policy: "no-referrer" }
}));
app.use(express.json({ limit: "64kb" }));
app.use(session({
    name: "smartview.sid",
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        maxAge: 30 * 60 * 1000
    }
}));

function readAdmin() {
    try {
        return JSON.parse(fs.readFileSync(ADMIN_FILE, "utf8"));
    } catch (error) {
        if (error.code !== "ENOENT") console.error("Could not read dashboard account file.");
        return null;
    }
}

function saveAdmin(password) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(password, salt, 64).toString("hex");
    fs.writeFileSync(ADMIN_FILE, JSON.stringify({ salt, hash }), { mode: 0o600 });
}

function passwordMatches(password, admin) {
    if (!admin || typeof password !== "string") return false;
    const expected = Buffer.from(admin.hash, "hex");
    const actual = crypto.scryptSync(password, admin.salt, 64);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function hashToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function findByToken(token) {
    if (typeof token !== "string" || token.length < 40 || token.length > 100) return null;
    const tokenHash = hashToken(token);
    for (const item of sessions.values()) {
        const stored = Buffer.from(item.tokenHash, "hex");
        const supplied = Buffer.from(tokenHash, "hex");
        if (stored.length === supplied.length && crypto.timingSafeEqual(stored, supplied)) return item;
    }
    return null;
}

function requireAdmin(req, res, next) {
    if (!req.session.adminId) return res.status(401).json({ error: "Sign in to continue." });
    next();
}

function publicSession(item) {
    const now = Date.now();
    return {
        id: item.id,
        status: item.status,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        deviceConnected: item.ownerLastSeen > now - 20_000,
        monitorConnected: item.monitorLastSeen > now - 20_000,
        label: item.label
    };
}

function endSession(item) {
    item.status = "ended";
    item.endedAt = Date.now();
    item.offer = null;
    item.answer = null;
    item.ownerCandidates = [];
    item.monitorCandidates = [];
}

app.get("/", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "landing.html")));
app.get("/dashboard", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));
app.get("/join/:token", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(PUBLIC_DIR, "join.html"));
});
app.use(express.static(PUBLIC_DIR, { index: false, maxAge: "1h" }));

app.get("/api/health", (_req, res) => res.json({ status: "online", application: "SmartView" }));
app.get("/api/auth/status", (req, res) => res.json({
    configured: Boolean(readAdmin()),
    authenticated: Boolean(req.session.adminId)
}));

app.post("/api/auth/setup", (req, res) => {
    if (readAdmin()) return res.status(409).json({ error: "Dashboard setup is already complete." });
    const { password } = req.body || {};
    if (typeof password !== "string" || password.length < 14 || password.length > 128) {
        return res.status(400).json({ error: "Use a password between 14 and 128 characters." });
    }
    saveAdmin(password);
    req.session.regenerate((error) => {
        if (error) return res.status(500).json({ error: "Could not start a secure dashboard session." });
        req.session.adminId = "dashboard-admin";
        res.json({ authenticated: true });
    });
});

app.post("/api/auth/login", (req, res) => {
    const key = req.ip || "unknown";
    const now = Date.now();
    const current = loginAttempts.get(key);
    if (current && current.until > now && current.count >= 8) {
        return res.status(429).json({ error: "Too many sign-in attempts. Try again in 15 minutes." });
    }
    const { password } = req.body || {};
    if (!passwordMatches(password, readAdmin())) {
        const entry = current && current.until > now ? current : { count: 0, until: now + 15 * 60 * 1000 };
        entry.count += 1;
        loginAttempts.set(key, entry);
        return res.status(401).json({ error: "That password did not match." });
    }
    loginAttempts.delete(key);
    req.session.regenerate((error) => {
        if (error) return res.status(500).json({ error: "Could not start a secure dashboard session." });
        req.session.adminId = "dashboard-admin";
        res.json({ authenticated: true });
    });
});

app.post("/api/auth/logout", requireAdmin, (req, res) => {
    req.session.destroy(() => {
        res.clearCookie("smartview.sid", { httpOnly: true, sameSite: "strict" });
        res.status(204).end();
    });
});

app.get("/api/sessions", requireAdmin, (_req, res) => {
    res.json([...sessions.values()].map(publicSession).sort((a, b) => b.createdAt - a.createdAt));
});

app.post("/api/sessions", requireAdmin, (req, res) => {
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString("base64url");
    const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 60) : "Device owner";
    const item = {
        id,
        tokenHash: hashToken(token),
        label: label || "Device owner",
        status: "waiting",
        createdAt: Date.now(),
        expiresAt: Date.now() + WAITING_TTL_MS,
        ownerLastSeen: 0,
        monitorLastSeen: Date.now(),
        offer: null,
        answer: null,
        ownerCandidates: [],
        monitorCandidates: []
    };
    sessions.set(id, item);
    res.status(201).json({ ...publicSession(item), link: `${PUBLIC_ORIGIN}/join/${token}` });
});

app.delete("/api/sessions/:id", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item) return res.status(404).json({ error: "Session not found." });
    endSession(item);
    res.status(204).end();
});

app.get("/api/sessions/:id/offer", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item || item.status === "ended") return res.status(410).json({ error: "Session has ended." });
    item.monitorLastSeen = Date.now();
    res.json({ offer: item.offer, status: item.status });
});

app.post("/api/sessions/:id/answer", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item || item.status === "ended") return res.status(410).json({ error: "Session has ended." });
    if (!req.body?.answer || typeof req.body.answer.sdp !== "string") {
        return res.status(400).json({ error: "A valid WebRTC answer is required." });
    }
    item.answer = req.body.answer;
    item.status = "connecting";
    item.expiresAt = Date.now() + ACTIVE_TTL_MS;
    res.json({ ok: true });
});

app.post("/api/sessions/:id/connected", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item || item.status === "ended") return res.status(410).json({ error: "Session has ended." });
    item.status = "connected";
    item.monitorLastSeen = Date.now();
    res.json({ ok: true });
});

app.get("/api/sessions/:id/ice", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item || item.status === "ended") return res.status(410).json({ error: "Session has ended." });
    item.monitorLastSeen = Date.now();
    const after = Number(req.query.after) || 0;
    res.json({ candidates: item.ownerCandidates.filter((entry) => entry.sequence > after) });
});

app.post("/api/sessions/:id/ice", requireAdmin, (req, res) => {
    const item = sessions.get(req.params.id);
    if (!item || item.status === "ended") return res.status(410).json({ error: "Session has ended." });
    if (!req.body?.candidate) return res.status(400).json({ error: "An ICE candidate is required." });
    if (item.monitorCandidates.length >= 256) return res.status(429).json({ error: "The candidate queue is full." });
    item.monitorCandidates.push({ sequence: item.monitorCandidates.length + 1, candidate: req.body.candidate });
    res.status(201).json({ ok: true });
});

app.get("/api/signal/:token/state", (req, res) => {
    const item = findByToken(req.params.token);
    if (!item || item.status === "ended" || item.expiresAt < Date.now()) {
        return res.status(410).json({ error: "This sharing link has expired or been closed." });
    }
    item.ownerLastSeen = Date.now();
    res.set("Cache-Control", "no-store").json({ status: item.status, expiresAt: item.expiresAt });
});

app.post("/api/signal/:token/offer", (req, res) => {
    const item = findByToken(req.params.token);
    if (!item || item.status === "ended" || item.expiresAt < Date.now()) {
        return res.status(410).json({ error: "This sharing link has expired or been closed." });
    }
    if (item.offer) return res.status(409).json({ error: "This invite has already been used. Ask the operator for a new link." });
    if (req.body?.consent !== true || !req.body?.offer || typeof req.body.offer.sdp !== "string") {
        return res.status(400).json({ error: "Explicit consent and a valid connection offer are required." });
    }
    item.offer = req.body.offer;
    item.status = "consented";
    item.ownerLastSeen = Date.now();
    item.expiresAt = Date.now() + ACTIVE_TTL_MS;
    res.json({ ok: true });
});

app.get("/api/signal/:token/answer", (req, res) => {
    const item = findByToken(req.params.token);
    if (!item || item.status === "ended" || item.expiresAt < Date.now()) {
        return res.status(410).json({ error: "This sharing link has expired or been closed." });
    }
    item.ownerLastSeen = Date.now();
    res.set("Cache-Control", "no-store").json({ answer: item.answer, status: item.status });
});

app.get("/api/signal/:token/ice", (req, res) => {
    const item = findByToken(req.params.token);
    if (!item || item.status === "ended" || item.expiresAt < Date.now()) {
        return res.status(410).json({ error: "This sharing link has expired or been closed." });
    }
    item.ownerLastSeen = Date.now();
    const after = Number(req.query.after) || 0;
    res.json({ candidates: item.monitorCandidates.filter((entry) => entry.sequence > after) });
});

app.post("/api/signal/:token/ice", (req, res) => {
    const item = findByToken(req.params.token);
    if (!item || item.status === "ended" || item.expiresAt < Date.now()) {
        return res.status(410).json({ error: "This sharing link has expired or been closed." });
    }
    if (!req.body?.candidate) return res.status(400).json({ error: "An ICE candidate is required." });
    if (item.ownerCandidates.length >= 256) return res.status(429).json({ error: "The candidate queue is full." });
    item.ownerCandidates.push({ sequence: item.ownerCandidates.length + 1, candidate: req.body.candidate });
    item.ownerLastSeen = Date.now();
    res.status(201).json({ ok: true });
});

app.post("/api/signal/:token/stop", (req, res) => {
    const item = findByToken(req.params.token);
    if (item) endSession(item);
    res.status(204).end();
});

app.post("/api/demo-request", (req, res) => {
    const { email, organization, useCase } = req.body || {};
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase().slice(0, 254) : "";
    const cleanOrganization = typeof organization === "string" ? organization.trim().slice(0, 120) : "";
    const cleanUseCase = typeof useCase === "string" ? useCase.trim().slice(0, 80) : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: "Enter a valid work email address." });
    }
    if (cleanOrganization.length < 2) {
        return res.status(400).json({ error: "Enter your organization or team name." });
    }
    if (!cleanUseCase) {
        return res.status(400).json({ error: "Select how you would use SmartView." });
    }
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const request = {
        id: crypto.randomUUID(),
        email: cleanEmail,
        organization: cleanOrganization,
        useCase: cleanUseCase,
        createdAt: new Date().toISOString()
    };
    fs.appendFileSync(DEMO_REQUESTS_FILE, JSON.stringify(request) + "\n", { mode: 0o600 });
    res.status(201).json({ ok: true, reference: request.id });
});

app.use((error, _req, res, _next) => {
    if (res.headersSent) return;
    console.error("Request failed:", error.message);
    res.status(error.status || 500).json({ error: "The request could not be completed." });
});

setInterval(() => {
    const now = Date.now();
    for (const [id, item] of sessions) {
        if ((item.status === "ended" && now - item.endedAt > 60_000) || item.expiresAt < now) sessions.delete(id);
    }
    for (const [key, entry] of loginAttempts) if (entry.until < now) loginAttempts.delete(key);
}, 60_000).unref();

app.listen(PORT, HOST, () => {
    console.log("SmartView security dashboard is ready.");
    console.log(`Local address: http://${HOST}:${PORT}`);
});
