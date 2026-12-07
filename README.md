# ClipBoard

Clean-room cross-device online clipboard built with **Next.js (App Router + TypeScript + Tailwind CSS)**, backed by **Upstash Redis** for 6-digit codes and **Cloudflare R2** for direct browser file/image uploads (with automatic Vercel Blob or local in-memory dev fallbacks).

## Features
- **Live P2P (WebRTC DataChannels + Auto E2EE Relay):** Connect 2+ open devices via a 6-digit code or QR code (`/live/<code>`) to stream text, pasted screenshots, and large files directly peer-to-peer with DTLS encryption — using **zero Redis or Blob storage** after pairing. If a strict NAT/firewall blocks direct P2P, ClipBox automatically falls back to an **AES-256-GCM end-to-end encrypted relay** (and optionally supports Cloudflare TURN via `CLOUDFLARE_TURN_TOKEN_ID` / `CLOUDFLARE_TURN_API_TOKEN`).
- **Async Send & Retrieve with 6-digit codes** (`100000`–`999999`) or direct shareable URLs (`/<code>`).
- **Text, Image, and File support** including `Ctrl+V` image paste and `navigator.clipboard.read()` ("Send Clipboard").
- **Direct-to-storage multipart uploads** (bypassing Vercel's 4.5 MB limit):
  - **Vercel Blob:** up to **50 MB** images / **500 MB** files (auto-expires after 1 day via `ttlDays: 1`)
  - **Cloudflare R2:** up to **25 MB** images / **100 MB** files (configurable in [`src/lib/config.ts`](src/lib/config.ts))
- **Configurable TTL** (`5 min`, `17 min` default, `1 hour`, `24 hours`) + **Burn after reading** one-time retrieval.
- **Anti-abuse protection:** SHA-256 Proof-of-Work on writes and 300-iteration Sloth VDF on reads (`src/lib/anti-abuse.ts`).

## Local Development

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Without Redis/R2 environment variables, ClipBoard runs against an in-memory store automatically (images/files up to 2 MB inline).

## Where to Customize
- **App name, TTL presets, size limits, PoW/VDF settings:** [`src/lib/config.ts`](src/lib/config.ts)
- **Theme colors & typography tokens:** [`src/app/globals.css`](src/app/globals.css)
- **UI panels:** [`src/components/SendPanel.tsx`](src/components/SendPanel.tsx), [`src/components/RetrievePanel.tsx`](src/components/RetrievePanel.tsx), [`src/components/BrandHeader.tsx`](src/components/BrandHeader.tsx)
- **API & storage logic:** [`src/lib/r2.ts`](src/lib/r2.ts), [`src/lib/storage.ts`](src/lib/storage.ts), [`src/app/api/clips/blob/route.ts`](src/app/api/clips/blob/route.ts), [`src/app/api/clips/presign/route.ts`](src/app/api/clips/presign/route.ts), [`src/app/api/clips/route.ts`](src/app/api/clips/route.ts), [`src/app/api/clips/[code]/route.ts`](src/app/api/clips/[code]/route.ts)

## Cloudflare R2 Setup (10 GB Free, up to 100 MB Files)

1. In Cloudflare Dashboard -> **R2 Object Storage**, create a bucket (e.g. `clipboard-files`).
2. Under **Manage R2 API Tokens**, create an **Object Read & Write** API token scoped to that bucket, and add these 4 environment variables in **Vercel -> Project Settings -> Environment Variables** (or `.env.local` locally):
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET_NAME`
3. **Bucket CORS Policy** (R2 Bucket -> **Settings -> CORS Policy** — required so browsers can upload directly to R2):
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
4. **Automatic Expiration Lifecycle Rule** (R2 Bucket -> **Settings -> Object lifecycle rules**):
   - Create a rule matching prefix `clips/` to **Delete uploaded objects after `1` day**. This automatically cleans up expired or burned objects with zero cron jobs.

## Deploy to Vercel & Attach Your Subdomain

1. Push to GitHub and import the repository at [vercel.com/new](https://vercel.com/new) (or run `npx vercel login` then `npx vercel --prod`).
2. In your Vercel Project Dashboard -> **Storage** -> **Create Database** -> **Upstash Redis** (connect to inject `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`).
3. Add the 4 `R2_*` environment variables above, then **Redeploy** so the environment variables take effect.
4. Go to **Settings -> Domains** (or `npx vercel domains add clip.yourdomain.com`) and create a `CNAME` DNS record for `clip` pointing to `cname.vercel-dns.com`.
