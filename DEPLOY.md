# Deploying Cynthia (comparison and exact steps)

Nothing here has been deployed for you. Pick one option and follow its steps.

## What the host must provide

| Requirement | Why |
| --- | --- |
| Public **https** + **wss** (TLS) | Twilio only calls https webhooks and only connects to `wss://` sockets. |
| **Always on, no cold starts** | Twilio waits only about 15 seconds for the webhook. A sleeping free instance that takes 30 to 60 seconds to wake means a dropped call. |
| Long-lived WebSockets (5+ minutes) | One socket stays open for the whole call. |
| Persistent disk (small) | `DATA_DIR` holds bookings, call logs and edited profiles as JSON. Without a volume they reset on every redeploy. |
| Region near your users | Lower latency means snappier turns. US East or London are good for US/UK judges. |

## Comparison (check current pricing pages; free tiers change often)

| Option | Cost for always-on | WebSockets | Persistent disk | Effort | Verdict |
| --- | --- | --- | --- | --- | --- |
| **Fly.io** | No free tier for new accounts; a `shared-cpu-1x` 256 MB machine is roughly $2 to $3 a month, plus about $0.15/GB for a volume | Yes | Yes (volumes) | Low (Dockerfile included) | **Recommended for the hackathon.** Always on, close to Twilio US/EU, cheap. |
| **Render** | Free web services **sleep after 15 minutes idle** (cold start of about 1 minute). The Starter plan (about $7 a month) is always on. | Yes | Paid disks only | Very low | Free tier is unsuitable for phone calls; Starter works well. |
| **Railway** | One-time trial credit, then the Hobby plan (about $5 a month, includes usage) | Yes | Yes (volumes) | Very low | Good paid option, simple UI. |
| **Oracle Cloud Always Free VM + Cloudflare Tunnel** | $0 (Ampere A1 / E2 micro "Always Free") | Yes (through the tunnel) | Yes (VM disk) | Medium (Linux admin) | Only truly free always-on choice. Sign-up can reject some cards. |
| **Existing VPS (e.g. a DigitalOcean droplet) + Cloudflare Tunnel or Caddy** | Whatever you already pay | Yes | Yes | Medium | Cheapest if you already have a server. Run Cynthia in Docker next to other apps. |
| **Cloudflare Tunnel to your laptop** (`cloudflared tunnel --url`) | $0 | Yes | Yes | Very low | Fine for recording the demo video. Not for judging, since the laptop has to stay on. |

**Recommendation:** use Fly.io (about $3 a month) for the judging window. Use your own VPS with Cloudflare Tunnel if you'd rather not add another provider. Use the laptop tunnel only to record the video.

---

## Option A: Fly.io (recommended)

```bash
# 1. Install flyctl: https://fly.io/docs/flyctl/install/   (Windows PowerShell)
iwr https://fly.io/install.ps1 -useb | iex
fly auth signup            # or: fly auth login   (adds a card)

# 2. From the repo folder: create the app without deploying yet
cd cynthia-receptionist
fly launch --no-deploy --name cynthia-receptionist --region iad --internal-port 8080
#   - "Would you like to tweak these settings?"  -> No
#   - It detects the Dockerfile and writes fly.toml

# 3. Persistent volume for bookings / call logs
fly volumes create ada_data --size 1 --region iad
```

Edit `fly.toml` so it matches this. The key parts are the mount, and keeping a machine running:

```toml
app = "cynthia-receptionist"
primary_region = "iad"

[build]

[env]
  PORT = "8080"
  DATA_DIR = "/data"

[mounts]
  source = "ada_data"
  destination = "/data"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "off"     # never sleep - calls must connect instantly
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    grace_period = "10s"
    interval = "30s"
    method = "GET"
    path = "/healthz"
    timeout = "5s"

[[vm]]
  size = "shared-cpu-1x"
  memory = "256mb"
```

```bash
# 4. Secrets (never put them in fly.toml)
fly secrets set PUBLIC_BASE_URL=https://cynthia-receptionist.fly.dev \
  TWILIO_ACCOUNT_SID=AC... TWILIO_AUTH_TOKEN=... TWILIO_PHONE_NUMBER=+1... \
  OWNER_PHONE=+234... LLM_API_KEY=gsk_... ADMIN_PASSWORD=... SESSION_SECRET=... \
  DEMO_ACCESS_CODE=... DEMO_ALLOWED_PREFIXES=+1,+44,+234

# 5. Deploy (only when you are ready)
fly deploy
fly scale count 1          # exactly one machine: the JSON store is single-instance
fly logs                   # watch calls live
```

Your webhook is `https://cynthia-receptionist.fly.dev/twilio/voice`. Fly terminates TLS, so `wss://cynthia-receptionist.fly.dev/relay` works with no extra setup.

> Keep exactly **one** machine. The JSON store and the no-double-booking guarantee are per process. Move to Postgres/SQLite-on-LiteFS before scaling out.

## Option B: Render

1. Push the repo to GitHub (already done: `bobbiejoe0/cynthia-receptionist`).
2. https://dashboard.render.com, then **New > Web Service**, then connect the repo.
3. **Runtime:** Docker (uses the included `Dockerfile`). **Region:** Oregon/Ohio (US) or Frankfurt.
4. **Instance type: Starter** (the free type sleeps and drops calls).
5. **Advanced > Add Disk:** mount path `/data`, 1 GB.
6. **Environment:** add the same variables as in `.env.example`, with `PUBLIC_BASE_URL=https://<service>.onrender.com` and `DATA_DIR=/data`.
7. **Health check path:** `/healthz`. Then **Create Web Service**.

## Option C: Railway

1. https://railway.com, then **New Project > Deploy from GitHub repo**, then pick `cynthia-receptionist`. It builds the Dockerfile.
2. **Settings > Networking > Generate Domain** gives you `https://<name>.up.railway.app`.
3. **Variables:** paste your `.env` values (set `PUBLIC_BASE_URL` to the generated domain, `DATA_DIR=/data`).
4. Right-click the service, then **Attach Volume**, mount path `/data`.
5. Keep **Serverless / App Sleeping** turned **off**.

## Option D: A small VPS (Oracle Always Free, or a VPS you already have) + Cloudflare Tunnel

The tunnel gives you https/wss without opening ports or managing certificates. You need a domain on Cloudflare (free plan) for a stable hostname.

```bash
# on the server (Ubuntu), as a normal user
sudo apt-get update && sudo apt-get install -y docker.io git
git clone https://github.com/bobbiejoe0/cynthia-receptionist.git && cd cynthia-receptionist
cp .env.example .env && nano .env        # fill in keys; PUBLIC_BASE_URL=https://ada.yourdomain.com
sudo docker build -t ada .
sudo docker run -d --name ada --restart unless-stopped --env-file .env \
  -e DATA_DIR=/data -v ada-data:/data -p 127.0.0.1:8080:8080 ada

# Cloudflare Tunnel (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o cf.deb   # use -arm64 on Oracle Ampere
sudo dpkg -i cf.deb
cloudflared tunnel login                         # pick your domain
cloudflared tunnel create ada
cloudflared tunnel route dns ada ada.yourdomain.com
cat > ~/.cloudflared/config.yml <<EOF
tunnel: ada
credentials-file: /home/$USER/.cloudflared/$(ls ~/.cloudflared | grep json | head -1)
ingress:
  - hostname: ada.yourdomain.com
    service: http://localhost:8080
  - service: http_status:404
EOF
sudo cloudflared --config ~/.cloudflared/config.yml service install
```

Cloudflare Tunnels pass WebSockets through by default. If the VPS already runs other apps, Cynthia only uses port 8080 on localhost (change the left side of `-p` if that port is taken).

## Option E: Quick tunnel from your laptop (for recording the video)

```bash
npm run build && npm start                          # terminal 1 (PORT=8080)
cloudflared tunnel --url http://localhost:8080      # terminal 2, prints https://<random>.trycloudflare.com
```

Put the printed URL into `PUBLIC_BASE_URL` in `.env`, restart `npm start`, and paste `https://<random>.trycloudflare.com/twilio/voice` into the Twilio number's voice webhook. The URL changes every run.

## After deploying

1. `curl https://YOUR-HOST/healthz` should return `{"ok":true}`.
2. Set the Twilio voice webhook (see [SETUP_TWILIO.md](SETUP_TWILIO.md), step 5).
3. Call the number, then check `/admin`.
4. Run the live simulator from your machine against your LLM key: `npm run simulate -- --live`.
