# Hotel WebApp (Complete) — with Midtrans Snap sandbox integration

Features added vs prototype:
- Midtrans Snap payment integration (sandbox-ready). Payment flow: create Snap token -> client-side snap popup -> server receives notification and marks reservation confirmed.
- OTA webhook example with mapping and signature example placeholder.
- Improved README and instructions for running locally and testing payments.

## Run locally
1. Install Node.js LTS.
2. Extract zip & open folder in terminal.
3. Install & init DB:
   ```bash
   npm install
   npm run initdb
   cp .env.example .env   # set MIDTRANS keys if you want to test payment sandbox
   npm start
   ```
4. Open http://localhost:3000
   - Admin: http://localhost:3000/admin (basic auth from .env)

## Testing Midtrans (sandbox)
- Get sandbox keys from Midtrans dashboard (or use example test keys).
- Make a booking and on the checkout page you'll see a "Bayar dengan Midtrans" button which opens the sandbox Snap popup.
- After payment, Midtrans will send a notification to `/payment/notification` (in local testing you can simulate or use ngrok to expose your localhost).

## Notes
- This is still a starting point. For production, secure webhooks, enable HTTPS, harden auth, and run on a proper host.

---
## Deploying (quick options)

### 1) Deploy with Docker (VPS / server)
Build and run:
```bash
docker build -t hotel-webapp .
docker run -e ADMIN_USER=admin -e ADMIN_PASS=admin123 -e MIDTRANS_SERVER_KEY=your_key -e MIDTRANS_CLIENT_KEY=your_ck -p 3000:3000 hotel-webapp
```

### 2) Deploy to Render.com
- Create a new **Web Service**, connect your Git repo, and add `render.yaml` at the repo root (included).
- Set Environment variables in Render: `ADMIN_USER`, `ADMIN_PASS`, `MIDTRANS_*`, `BASE_URL`.
- Deploy — Render will run `npm install` and `npm start`.

### 3) Deploy to Railway / Heroku
- Push repo to GitHub, connect to Railway/Heroku, set env vars, and deploy (Procfile is included).

### 4) Expose local server for webhook testing
Use `ngrok` to expose local server to receive Midtrans notifications:
```bash
ngrok http 3000
# then set Midtrans notification URL to https://<ngrok-id>.ngrok.io/payment/notification
```

Security reminder: for production enable HTTPS, secure webhook signatures, and use strong admin credentials.
