# ClipBoard

Fast, clean-room cross-device online clipboard & real-time WebRTC file sharing app built with **Next.js 16 (App Router + TypeScript + Tailwind CSS v4)**, backed by **Upstash Redis** for ephemeral 6-digit codes and **Vercel Blob** (with OIDC Private & Public store support) or **Cloudflare R2** for large async uploads — plus **Full-Mesh Live P2P** rooms that stream directly between devices with **zero storage used**.

---

## Features

### 1. Live P2P Rooms (`/live/<code>`)
- **Multi-Device 6-Digit & QR Pairing:** Start a room on one device and scan the QR code or enter the 6-digit code on phones, tablets, or laptops (`/live/<code>`).
- **Full-Mesh WebRTC DataChannels:** Every participant connects directly peer-to-peer to every other device (using deterministic initiator pairing `selfId < remotePeerId` to prevent SDP glare), eliminating Host bottlenecks in 3+ device rooms.
- **Batched Trickle ICE:** Exchanges SDP offers/answers immediately and streams batched ICE candidates every `150ms` for fast (< 1s) connections and reliable NAT traversal.
- **Zero Automatic Blob Storage:** Live transfers stream DTLS-encrypted directly between browsers and **never automatically consume Vercel Blob quota**.
- **Smooth, Low-RAM Large File Streaming:** Uses `64 KB` framed binary chunks, tuned SCTP backpressure (`512 KB` low / `4 MB` high-water mark), `200ms`-throttled React progress updates, and zero-copy `Blob` assembly on completion.
- **Strict NAT & CGNAT Resilience:**
  - **Optional TURN Add-on (Zero Storage):** Supports ephemeral TURN credentials via Metered TURN REST API (`METERED_DOMAIN` + `METERED_API_KEY`), Cloudflare Calls TURN, or custom `TURN_URLS` — strictly as a fallback behind direct LAN/STUN P2P.
  - **Room-Authenticated ICE Endpoint:** `GET /api/live/ice` exposes public STUN servers only (never leaks credentials); TURN credentials are issued solely via `POST /api/live/ice` to peers actively joined in a room.
  - **Automatic AES-256-GCM E2EE Relay Fallback:** If WebRTC P2P is blocked on a device, text and small images (`<= 120 KB`) automatically deliver via end-to-end encrypted Upstash Redis relay, alongside per-peer **`Retry P2P`** buttons and an explicit opt-in **`Share via Blob`** action on large file cards.
- **Host Controls:** Lock/Unlock Room (`423` for unauthorized joins) and Close Room.

### 2. Async Send & Retrieve (`/<code>`)
- **6-Digit Retrieval Codes** (`100000`–`999999`) and direct shareable links (`/<code>`).
- **Text, Image & File Clipboard Support:** Paste text, drop files, `Ctrl+V` images directly, or use one-click **Send Clipboard** (`navigator.clipboard.read()`).
- **Direct Browser Multipart Uploads** (bypasses Vercel's 4.5 MB serverless body limit):
  - **Vercel Blob (OIDC Private or Public):** Up to **50 MB** images / **500 MB** files using `handleUploadPresigned` + `issueSignedToken` + `uploadPresigned`, with short-lived presigned `GET` URLs (`ttlDays: 1` auto-expiration).
  - **Cloudflare R2 (Optional):** Up to **25 MB** images / **100 MB** files via S3 presigned URLs.
  - **Inline Fallback:** Up to **2 MB** directly in Redis/local memory when no object store is configured.
- **Expiration & One-Time Burn:** Presets (`5 min`, `17 min` default, `1 hour`, `24 hours`) + **Burn after reading**.
- **Anti-Abuse Protection:** SHA-256 Proof-of-Work on writes and 300-iteration Sloth VDF on reads ([`src/lib/anti-abuse.ts`](src/lib/anti-abuse.ts)).

---

## API Overview

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Runtime status (`driver`, `fileBackend`, `blobAccess`, size limits, PoW/VDF config) |
| `POST /api/clips` | Create text/inline clip, or register completed Blob/R2 upload |
| `GET /api/clips/[code]` | Sloth VDF-verified clip lookup + presigned Private Blob / R2 download URL |
| `POST /api/clips/blob` | OIDC/Token presigned client upload signer (`handleUploadPresigned` + PoW) |
| `POST /api/clips/blob/sign` | Short-lived presigned `GET` URL generator for explicit Live opt-in Blob shares |
| `POST /api/clips/presign` | Cloudflare R2 presigned `PUT` URL generator |
| `POST /api/live` | Create a 6-digit Live P2P room (`hostToken` + `roomSecret`) |
| `GET / POST / DELETE /api/live/[room]` | Full-mesh signaling (`mesh-join`, `mesh-signal`, `mesh-leave`), E2EE relay, lock, close |
| `GET / POST /api/live/ice` | Public `GET` returns STUN only; room-authenticated `POST` issues TURN servers |

---

## Local Development

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Without external storage env vars, ClipBoard runs against an automatic in-memory store (up to `2 MB` inline files, plus full local Live P2P rooms).

---

## Where to Customize
- **App name, TTL presets, size limits, PoW/VDF & Blob config:** [`src/lib/config.ts`](src/lib/config.ts)
- **Theme colors & typography tokens:** [`src/app/globals.css`](src/app/globals.css)
- **UI components:** [`src/components/SendPanel.tsx`](src/components/SendPanel.tsx), [`src/components/RetrievePanel.tsx`](src/components/RetrievePanel.tsx), [`src/components/LivePanel.tsx`](src/components/LivePanel.tsx), [`src/components/BrandHeader.tsx`](src/components/BrandHeader.tsx)
- **WebRTC, crypto & signaling:** [`src/lib/webrtc.ts`](src/lib/webrtc.ts), [`src/lib/live-crypto.ts`](src/lib/live-crypto.ts), [`src/lib/live-signaling.ts`](src/lib/live-signaling.ts)
- **Storage & upload routes:** [`src/lib/storage.ts`](src/lib/storage.ts), [`src/lib/r2.ts`](src/lib/r2.ts), [`src/app/api/clips/blob/route.ts`](src/app/api/clips/blob/route.ts), [`src/app/api/clips/blob/sign/route.ts`](src/app/api/clips/blob/sign/route.ts), [`src/app/api/clips/presign/route.ts`](src/app/api/clips/presign/route.ts)

---

## Deploy on Vercel (100% Free Tier Setup)

### 1. Upstash Redis + Vercel Blob (up to 500 MB Async Files)
1. Push this repo to GitHub and import it in the [Vercel Dashboard](https://vercel.com/new).
2. Open your project -> **Storage** -> **Create Database**:
   - Connect **Upstash for Redis** (free tier) to inject `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
   - Connect **Blob** (free Hobby tier, 1 GB). Newer Vercel Blob stores connect as **Private** via OIDC (`BLOB_STORE_ID` + runtime `VERCEL_OIDC_TOKEN`) — no static `BLOB_READ_WRITE_TOKEN` is required (`ClipBoard` supports both OIDC Private stores and static tokens automatically; set `BLOB_ACCESS=public` only if using a public store via OIDC).
3. Deploy — the header badge will display **`Upstash Redis + Blob`** and the **Send** tab will unlock **50 MB** images and **500 MB** files.

### 2. Optional Free TURN Add-on (Zero Storage for Strict NAT / Mobile Data)
Adding TURN **does not replace direct P2P** — WebRTC still prefers local LAN and direct STUN connections first, and only routes live encrypted packets through TURN when a router/carrier blocks direct P2P (**0 Blob storage, 0 Redis storage**).

- **Option A — Metered TURN REST API (Free tier, no card required, ephemeral credentials):**
  Add these 2 server-only variables in **Vercel -> Settings -> Environment Variables**:
  - `METERED_DOMAIN` = `<yourapp>.metered.live`
  - `METERED_API_KEY` = `<your secret Metered API key>`
- **Option B — Cloudflare Calls TURN (1,000 GB/month free):**
  - `CLOUDFLARE_TURN_TOKEN_ID`
  - `CLOUDFLARE_TURN_API_TOKEN`
- **Option C — Generic TURN server:**
  - `TURN_URLS`, optional `TURN_USERNAME`, optional `TURN_CREDENTIAL`

*(Never paste your account login password into `TURN_CREDENTIAL`; prefer Option A or B so short-lived TURN credentials are fetched server-side per room session.)*

### 3. Optional Cloudflare R2 Setup (10 GB Free)
*(Used instead of Vercel Blob when `R2_*` variables are present)*
1. Create an R2 bucket and an **Object Read & Write** API token, then set:
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`
2. **Bucket CORS Policy** (R2 Bucket -> **Settings -> CORS Policy**):
   ```json
   [
     {
       "AllowedOrigins": [
         "https://clip.yourdomain.com",
         "http://localhost:3000"
       ],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["Content-Type"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
3. **Lifecycle Rule:** Delete prefix `clips/` objects after `1` day.

### 4. Attach a Custom Subdomain
Go to **Vercel -> Settings -> Domains**, add your subdomain (e.g., `clipbox.yourdomain.com`), and point its DNS `CNAME` record to `cname.vercel-dns.com`.
