# SmartView

SmartView is a consent-first remote support dashboard. An operator creates a short-lived invite; the device owner reviews a disclosure, explicitly opts in, and then approves screen selection through the browser's native screen-sharing dialog. The operator can end the session, and the owner can stop sharing from SmartView or the browser controls.

## Run locally

1. Install Node.js 20 or later.
2. Install dependencies with `npm install`.
3. For local development, SmartView creates and persists a random session secret in the ignored `data/` directory. For production, set a unique `SESSION_SECRET` of at least 32 characters in the deployment environment. Do not commit secrets.
4. Start with `npm start` and open `http://127.0.0.1:3000`.
5. On first visit, set a strong dashboard password (14–128 characters). Its salted scrypt hash is stored in the ignored `data/` directory.
6. Sign in, choose **New session**, then share the single-use invite link directly with the intended device owner.

Screen capture is provided by the browser's `getDisplayMedia` API. It requires an explicit user gesture and browser permission; localhost is considered a secure context for development. For a different device or production use, serve SmartView over HTTPS. A device cannot reach another device's `127.0.0.1`; configure a trusted HTTPS reverse proxy, firewall, `HOST`, and `APP_ORIGIN` (for example, your HTTPS dashboard origin) as appropriate. Set `TRUST_PROXY=1` only when the app is behind a trusted single reverse proxy so secure cookies work correctly. Do not expose the first-run setup page to an untrusted network.

## Session behavior

- Unused invites expire after 10 minutes; an active session expires after 60 minutes.
- Session and signaling state is in memory and is removed on server restart.
- Video is sent using WebRTC between the two browsers. The app does not intentionally record or persist video or audio. A participant may still capture content outside SmartView.
- The current WebRTC configuration uses Google's public STUN service to help peers establish a direct connection. This reveals connection-routing metadata (including IP addresses) to the STUN service and may reveal network addresses to the other peer. For deployments requiring different network/privacy properties, configure an organization-managed STUN/TURN service and update both browser clients and the consent disclosure accordingly. Some networks require TURN for connectivity; this starter app does not provide a TURN relay.
- `express-session` uses its in-memory store here, suitable only for local/single-process testing. Use a maintained shared session store, HTTPS, secure proxy configuration, and operational monitoring before production deployment.

## Check

Run `npm test` for JavaScript syntax validation. `GET /api/health` provides a basic process health response.
