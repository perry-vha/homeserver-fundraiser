# Homeserver Fundraiser

[![Build & Publish Docker Image](https://github.com/perry-vha/homeserver-fundraiser/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/perry-vha/homeserver-fundraiser/actions/workflows/docker-publish.yml)
[![Docker Image (GHCR)](https://img.shields.io/badge/ghcr.io-homeserver--fundraiser-2496ED?logo=docker&logoColor=white)](https://github.com/perry-vha/homeserver-fundraiser/pkgs/container/homeserver-fundraiser)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted fundraising portal and animated donation thermometer for your homelab or family media server. It syncs your annual operating costs directly from your **[Wallos](https://github.com/ellite/Wallos)** instance (or uses a manual goal), lets friends and family chip in via direct P2P payment links & QR codes, posts live PNG thermometers to Discord, and tracks everything in a lightweight SQLite database.

![Homeserver Fundraiser Public Portal (Light)](docs/screenshots/portal-light.png)

<details>
<summary>View Dark Mode, Chip In Modal, Admin Dashboard & Discord Thermometer screenshots</summary>

### Public Portal (Dark Mode)
![Homeserver Fundraiser Public Portal (Dark)](docs/screenshots/portal-dark.png)

### Chip In Modal (Direct Payment Links & QR Codes)
![Chip In Modal](docs/screenshots/donate-modal.png)

### Admin Dashboard (Pending Pledges & Ledger)
![Admin Dashboard](docs/screenshots/admin-dashboard.png)

### Live Discord Thermometer PNG
![Discord Thermometer PNG](docs/screenshots/discord-thermometer.png)

</details>

---

## Features

- **Wallos API Target Sync**: Automatically pulls active subscriptions via `/api/subscriptions/get_subscriptions.php` and `/api/subscriptions/get_monthly_cost.php` with SQLite caching, in-flight deduplication, error backoff, optional category filtering, **"Covered through \<Month\>"** projection, and year-end frozen snapshots.
- **Animated Fundraising Thermometer**: Customizable vertical, horizontal, and compact layouts, accent themes, dynamic Wallos-driven milestones, stretch goals, fair-share per-user estimator, optional Kickstarter-style supporter perks, and public cost breakdown.
- **Frictionless Direct Payments**: Built-in Venmo, PayPal, Cash App, Zelle, Apple Cash, and custom payment link support with auto-generated QR codes, self-reported pledge confirmation queue, and optional Ko-fi webhook auto-logging.
- **Discord Thermometer, Bot & Push Alerts**: Webhook or outbound Discord Bot with interactive **Chip in** / **I sent it** buttons, `/fundraiser` slash command, customizable live PNG thermometer attachments (`@resvg/resvg-wasm`), optional message pinning, thank-you DMs, dedicated announcements channel, plus **ntfy** and **Gotify** admin alerts.
- **Hardened Admin Security**: Salted `scrypt` password hashing, zero default passwords (one-time startup `SETUP_TOKEN`), `SameSite=Strict` + Origin CSRF guards, revocable sessions (`Sign out all`), brute-force backoff, current-password re-auth for payout changes, optional Forward-Auth (Authelia/Authentik), and security audit logging.
- **Homelab Widgets & Automated Backups**: Live `/api/badge.svg`, `/api/widget` JSON (for Homepage / Homarr / Glance), `/embed` iframe view, CSV/JSON exports, and automated daily SQLite `VACUUM INTO` backups.

---

## Quick Start

### Option 1: Docker Compose (Recommended)

`docker-compose.yml` pulls the pre-built multi-arch (`linux/amd64`, `linux/arm64`) image from GHCR, runs as non-root `USER node`, drops all Linux capabilities, and binds to `127.0.0.1:3080` by default for safe reverse-proxying:

```bash
curl -O https://raw.githubusercontent.com/perry-vha/homeserver-fundraiser/main/docker-compose.yml
curl -O https://raw.githubusercontent.com/perry-vha/homeserver-fundraiser/main/.env.example
cp .env.example .env && chmod 600 .env
# Edit .env with your TZ, PUBLIC_BASE_URL, etc.
docker compose up -d
docker compose logs homeserver-fundraiser | grep SETUP_TOKEN
```

Open `http://localhost:3080`, click **Admin**, and enter the one-time `SETUP_TOKEN` to create your admin account.

### Option 2: Unraid

An Unraid Docker template is included at [`unraid/homeserver-fundraiser.xml`](unraid/homeserver-fundraiser.xml).

1. Create the persistent appdata folder with standard Unraid ownership:
   ```bash
   mkdir -p /mnt/user/appdata/homeserver-fundraiser/backups
   chown -R 99:100 /mnt/user/appdata/homeserver-fundraiser
   ```
2. Install the template into Unraid's user templates directory (or add a container manually in **Docker → Add Container** using `ghcr.io/perry-vha/homeserver-fundraiser:latest`):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/perry-vha/homeserver-fundraiser/main/unraid/homeserver-fundraiser.xml \
     -o /boot/config/plugins/dockerMan/templates-user/my-homeserver-fundraiser.xml
   ```
3. In Unraid's **Docker** tab, click **Add Container**, choose **homeserver-fundraiser** from the template dropdown, select your Docker network (e.g., the same custom bridge network as Wallos / Nginx Proxy Manager), and click **Apply**.
4. Open the container logs to copy your one-time `SETUP_TOKEN`, then visit `http://<unraid-ip>:3080` and click **Admin**.

> [!TIP]
> The Unraid template includes `--user 99:100 --security-opt=no-new-privileges:true --cap-drop=ALL` so the container runs securely as Unraid's standard `nobody:users` account with full write access to `/mnt/user/appdata/homeserver-fundraiser`.

### Option 3: Local Node.js (v22.5+)

```bash
git clone https://github.com/perry-vha/homeserver-fundraiser.git
cd homeserver-fundraiser
cp .env.example .env && chmod 600 .env
npm install
npm start
```

---

## Configuration

Most settings (Wallos URL/API key, payment handles, Discord bot/webhooks, milestones, perks, branding, and thermometer themes) can be configured directly from the **Admin Dashboard** and are persisted in SQLite. Environment variables control server runtime and optional bootstrap defaults:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3080` | HTTP port the server listens on |
| `HOST` | `0.0.0.0` | Bind interface inside the container |
| `TZ` | `UTC` | IANA timezone (e.g. `America/New_York`) for active year & dates |
| `DB_PATH` | `/app/data/fundraiser.db` | Path to the SQLite database file |
| `AUTO_BACKUP` | `1` | Enable automated daily SQLite backups (keeps last 7) |
| `BACKUP_DIR` | `/app/data/backups` | Destination directory for automated SQLite backups |
| `TRUST_PROXY` | `uniquelocal` | Express `trust proxy` setting (`loopback`, `uniquelocal`, `1`, etc.) |
| `TRUST_CLOUDFLARE` | `1` | Honor `CF-Connecting-IP` when running behind Cloudflare Tunnel/Proxy |
| `PUBLIC_BASE_URL` | *(empty)* | Canonical public URL (e.g. `https://fund.example.com`) for Discord links & embeds |
| `ADMIN_USERNAME` | *(empty)* | Optional: auto-bootstrap initial admin username on first boot |
| `ADMIN_PASSWORD` | *(empty)* | Optional: auto-bootstrap initial admin password (min 8 chars) |
| `SESSION_SECRET` | *(auto)* | Optional fixed secret (min 16 chars) for signing session cookies |
| `TRUST_FORWARD_AUTH` | `0` | Enable Authelia/Authentik header auth (only behind a trusted proxy) |
| `WALLOS_URL` | *(empty)* | Optional initial Wallos base URL (e.g. `http://Wallos:80`) |
| `WALLOS_API_KEY` | *(empty)* | Optional initial Wallos API key |
| `WALLOS_CATEGORY_FILTER` | *(empty)* | Filter Wallos subscriptions by category name or ID |
| `WALLOS_CACHE_MINUTES` | `15` | Minutes to cache Wallos API responses in SQLite |

See [`.env.example`](.env.example) for the complete list, including optional Discord, ntfy, and Gotify bootstrap variables.

### Resetting a Forgotten Admin Password

```bash
# Docker
docker exec -it homeserver-fundraiser npm run reset-admin -- admin "YourNewStrongPassword!"

# Local
npm run reset-admin -- admin "YourNewStrongPassword!"
```

---

## Reverse Proxy & Cloudflare Tunnel

Point Nginx Proxy Manager, Caddy, Traefik, or Cloudflare Tunnel to `http://homeserver-fundraiser:3080` (on the shared Docker network) or `http://127.0.0.1:3080` and ensure `X-Forwarded-For` and `X-Forwarded-Proto` are passed through.

---

## Homelab Widgets & Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Lightweight healthcheck (`{ "ok": true }`) |
| `GET /api/badge.svg` | Live shields-style SVG progress badge |
| `GET /api/widget` | Clean JSON summary for Homepage, Homarr, or Glance |
| `GET /api/thermometer.png` | Live rendered PNG thermometer card |
| `GET /embed` | Minimal frameless iframe view for dashboards |

---

## Development & Tests

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` and `node:test`):

```bash
npm install
npm test
npm run dev
```

---

## License

Released under the [MIT License](LICENSE).
