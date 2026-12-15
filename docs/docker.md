# Docker

Synapse can run in Docker on a server, reached only through Cloudflare Tunnel
([remote access](remote-access.md)). Docker Compose starts it with the computer and restarts it when
it stops, so no terminal has to stay open. The repository has what this needs:

| File | What it is |
|---|---|
| `Dockerfile` | The image: the frontend built with Node.js, then Python, Git, tini, esbuild and rclone. It starts `python server.py --container`. |
| `compose.yaml` | One Synapse, its tunnel (`cloudflared`) and, with the `localai` profile, LocalAI for [autocompletion](autocompletion.md). |
| `compose.nvidia.yaml` | Gives LocalAI an NVIDIA GPU (its CUDA image). |
| `docker/localai/` | The YAML configs of Autocompletion's default model and of Author Figurines' image model, for LocalAI's models folder. |
| `docker/updater/` | The updater: with the `updater` profile, it installs updates when you press Update Now in Settings → Updates ([updates](updates.md)). |
| `.env.example` | The settings `compose.yaml` reads. Copy it to `.env`, which git ignores. |

## Setting it up

You need Docker with Compose, a Cloudflare tunnel (Zero Trust → Networks → Tunnels → **Create a
tunnel** → Cloudflared) and, for LocalAI on a GPU, the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).

1. **Settings.** In the repository, `cp .env.example .env` and fill it in:
   - `SYNAPSE_PUBLIC_URL`, the address the tunnel serves (`https://synapse.example.com`);
   - `TUNNEL_TOKEN`, the token in the tunnel's install command;
   - `SYNAPSE_DATA`, `SYNAPSE_UID` and `SYNAPSE_GID`: the library folder and its owner (`id -u`, `id -g`);
   - `TZ`, the time zone that plugin schedules and backups follow (the container's is UTC otherwise).
2. **The data folder.** Make it before the first start (`mkdir -p data`), as the user who will own
   it. Docker would make a missing folder as root, and Synapse could not write to it. To move a
   library, stop Synapse and copy the whole folder.
3. **The tunnel's route.** In the dashboard, give the tunnel a public hostname (published
   application): your name, service type **HTTP**, URL `synapse:8000`, which is the Compose
   service, not `localhost`. Leave "HTTP Host Header" empty, since Synapse must see the public name.
   One tunnel can serve several hostnames, each with its own route.
4. **Start:** `docker compose up -d --build`, then `docker compose ps` until it says `healthy`.
5. **The first device**, from a terminal on the server:
   `docker compose exec synapse python server.py --pairing-link` prints a one-time link and a QR
   code. Open it on your phone, then add a passkey there ([remote access](remote-access.md#pairing-the-first-device---pairing-link)).
6. **Autocompletion (optional):** LocalAI, [below](#localai-for-autocompletion).
7. **Updates (optional).** To build from GitHub instead of the checkout, set
   `SYNAPSE_SOURCE=https://github.com/owner/Synapse.git#main`. Settings → Updates then lists newer
   commits. Update Now also needs the updater: `SYNAPSE_UPDATER_TOKEN`, `UPDATER_PROJECT_DIR` and
   the `updater` profile ([updates](updates.md#setting-it-up-docker)).

**Updating:** Update Now in Settings → Updates, with the updater. Without it, run
`docker compose up -d --build`, after a `git pull` if Synapse is built from the checkout.
`docker compose logs -f synapse` shows the server's output.

## What `--container` changes

In a container Synapse has to listen on `0.0.0.0`: the tunnel connects from a container of its
own. `--public-url` alone refuses that, because on a computer it would let the LAN bypass the tunnel.
`--container` (`server.py`, `container_mode`) allows it, with these rules:

- **It needs `--public-url`** and refuses `--lan`, `--host`, `--cert`/`--key`, `--allow-host`,
  `--debug`, `--window`, `--quit-when-closed` and `--make-shortcut`. The application factory also
  refuses a `Config` with `container` but no `public_url`, or with `lan`.
- **Only loopback and the public name** are accepted as `Host`, as with loopback listening
  (`config.lan` stays false). The service name (`synapse:8000`) and the container's IP are
  refused with 403.
- **Everyone signs in.** "This computer" is the container itself: its loopback, used by the health
  check and by `docker compose exec … --pairing-link`. The tunnel's requests come from
  cloudflared's container, and the host's come through the Docker network's gateway. Neither is
  this computer, so both need a signed-in device or a token, like any other device.
- **New files are private.** It sets `umask 077`, so what it writes to the bind-mounted data
  folder (and the notes history, plugin packages and bundles) is readable only by its owner.
- **The visitor's address.** Settings shows where each device was last used from. Outside a
  container that address is taken from `Cf-Connecting-Ip` only when the proxy is on this computer.
  In a container it is also taken from proxies on private networks (10/8, 172.16/12, 192.168/16,
  fc00::/7, `proxy.PRIVATE_NETWORKS`): the tunnel's container is one. The address is only shown,
  never used to decide anything.

## LocalAI for autocompletion

[LocalAI](https://localai.io) runs the model for [autocompletion](autocompletion.md), on the GPU
with `compose.nvidia.yaml`. One LocalAI serves every Synapse on the server. It keeps one model in
memory at a time (`LOCALAI_MAX_ACTIVE_BACKENDS=1`) and swaps models when asked for another, so an
image model can share the GPU later; while it makes an image, text suggestions pause quietly. It
frees the GPU after 30 idle minutes. Its files live in folders on the host, under `LOCALAI_DIR`
(default `./localai`, which git and the image ignore).

1. **Folders and profile.** As yourself: `mkdir -p localai/models localai/backends localai/cache`.
   In `.env`: `COMPOSE_PROFILES=localai` (with the updater: `localai,updater`) and, for the GPU,
   `COMPOSE_FILE=compose.yaml:compose.nvidia.yaml`. The GPU image is CUDA 12; with an NVIDIA
   driver from 580 on, `LOCALAI_IMAGE=localai/localai:v4.12.1-gpu-nvidia-cuda-13` works too.
2. **The model**, about 1.9 GB:
   ```bash
   cp docker/localai/qwen2.5-coder-1.5b.yaml localai/models/
   curl -fL -o localai/models/qwen2.5-coder-1.5b-instruct-q8_0.gguf \
     https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q8_0.gguf
   ```
   Another model is another pair: a GGUF file and a YAML file naming it (`name:` is the name
   Settings uses; copy the example and change `name` and `parameters.model`). Ollama's names work in
   Settings too: `qwen2.5-coder:3b` finds `qwen2.5-coder-3b`. LocalAI does not allow `:` in a name.
3. **Start and install the backend.** `docker compose up -d localai`, then, once:
   `docker compose exec localai /local-ai backends install llama-cpp` and
   `docker compose restart localai` (the running server does not see a backend installed by the
   command). LocalAI picks the CUDA build on the GPU image. The backends take about 4.4 GB with
   the image backend, and the download needs the internet (the `downloads` network).
4. **Check.** `docker compose ps` until LocalAI is `healthy`, then Settings → Autocompletion:
   it should say "Ready: qwen2.5-coder-1.5b in LocalAI". Turn Autocompletion on in Settings →
   Plugins first.

Ollama still works for autocompletion (Settings → Autocompletion → Model server), but Compose no
longer runs it. To keep one, define it in your own `compose.override.yaml` on the `models` network
and set `SYNAPSE_LOCAL_SERVICES=ollama=http://ollama:11434` (Synapse uses `localai` when both are
named).

### Moving from Ollama to LocalAI

On a server that ran the `ollama` profile, after updating Synapse to a version with LocalAI:

1. Make the folders and add the model (steps 1 and 2 above). For the model you had, say
   `qwen2.5-coder:3b`, use `qwen2.5-coder-3b-instruct-q4_k_m.gguf` from
   `Qwen/Qwen2.5-Coder-3B-Instruct-GGUF` and name its YAML `qwen2.5-coder-3b`: the setting needs no
   change.
2. In `.env`, replace `ollama` with `localai` in `COMPOSE_PROFILES`, and remove any
   `SYNAPSE_LOCAL_SERVICES` that names Ollama (the default is `localai=http://localai:8080`).
3. `docker compose up -d --remove-orphans` stops Ollama and starts LocalAI; install the backend
   (step 3 above). Every Synapse on the `models` network now uses LocalAI.
4. When suggestions work, delete Ollama's models: `docker volume rm synapse_ollama` (the `ollama`
   volume of earlier versions), or the folder you mounted instead.

Going back: set `COMPOSE_PROFILES` and `SYNAPSE_LOCAL_SERVICES` as before, and keep the Ollama
service in `compose.override.yaml`.

### The image model for Author Figurines

The [Author Figurines](plugins.md#optional-plugins-that-come-with-synapse) plugin makes its
portraits with FLUX.1 Kontext [dev] in the same LocalAI (`docker/localai/flux-kontext.yaml`). It
needs LocalAI's image backend and about 10 GB of model files; it runs in about two minutes per
image on an 8 GB GPU (peak about 7.3 GB); each figurine takes two images, the portrait and then
the same figure on a green screen, for the silhouette shown while it is locked, both at night.
Its weights are under Black Forest Labs' non-commercial
licence.

1. **Files.** Into `localai/models/`:
   `flux1-kontext-dev-Q4_K_S.gguf` (QuantStack/FLUX.1-Kontext-dev-GGUF),
   `t5-v1_1-xxl-encoder-Q4_K_M.gguf` (city96/t5-v1_1-xxl-encoder-gguf),
   `clip_l.safetensors` (comfyanonymous/flux_text_encoders) and `ae.safetensors` (the FLUX VAE),
   all from Hugging Face, then `cp docker/localai/flux-kontext.yaml localai/models/`.
2. **Backend.** `docker compose exec localai /local-ai backends install stablediffusion-ggml`, then
   `docker compose restart localai`.
3. **Check.** Settings → Author Figurines → Image model should say "Ready: flux-kontext in LocalAI."

LocalAI keeps one model in memory, so while a portrait is made, autocompletion requests fail. The
plugin makes portraits only in its night window (default 03:00–06:00), the night after the photo
was picked. Two Synapse instances sharing one LocalAI should use different windows.

## Model servers next to Synapse: local services

Autocompletion sends note text only to a model server on "this computer", meaning loopback
addresses (`plugins/autocompletion/server/client.py`, `local_url`). In Docker, LocalAI is another
container: `http://localai:8080`. The deployment names it with `--local-service NAME=URL`
(repeatable) or `SYNAPSE_LOCAL_SERVICES="localai=http://localai:8080"` (entries separated by
commas or spaces; a flag wins over the variable for the same name). `compose.yaml` sets the
variable.

- **Only from whoever starts the server.** A local service is never set in Settings. A device with
  a stolen cookie could otherwise point the server at addresses inside its network.
- **`plugin.http`** treats the exact origin of a local service (scheme, host and port) like
  loopback, for plugins with the `"loopback"` network permission. It skips proxies, has no rate
  gap and refuses embedded credentials. Other ports on that host stay out of reach, and so does the
  service for plugins without the permission. `plugin.http.local_service(name)` gives a plugin the
  address (plugin API 1.12, [plugins](plugins.md#reaching-the-web)).
- **Autocompletion** uses `local_service("localai")` (or else `local_service("ollama")`) in place
  of its server and address settings. Settings → Autocompletion then shows them read-only, with
  where they come from.

## The image

- **Two stages.** `node:22` runs `npm ci` and `npm run build`. The final image is `python:3.13-slim`
  with the locked requirements (`pip install --require-hashes --only-binary=:all:`), the built
  `frontend/js` and esbuild's own executable in `/usr/local/bin`. Bundled plugins' TypeScript
  frontends are bundled with it when they start (`backend/plugins/build.py`). `ensure_built` serves
  the built scripts without Node.js. Pillow is optional and not in the lock, so `view_image` sends
  large images unscaled.
- **Git** keeps the notes history. The container runs as the data folder's owner
  (`user:` in `compose.yaml`). Otherwise Git refuses the repository ("dubious ownership"), and the
  files would end up owned by another uid on the host.
- **One process.** tini starts `python server.py --container`, passes signals on and reaps the
  programs Synapse starts (git, esbuild, pip). `docker stop` sends SIGINT, like Ctrl+C. There is one
  server process with Werkzeug's threads, as `server.py` runs it. Passkey challenges, confirmations,
  the change feed and the plugins' jobs live in its memory, so it must never run as several worker
  processes.
- **Read-only.** The app folder belongs to root, and `compose.yaml` makes the container's
  filesystem read-only, apart from `/data` and a `/tmp` in memory (also `HOME`). It drops all
  capabilities and sets `no-new-privileges`. `PYTHONDONTWRITEBYTECODE` keeps Python from writing
  `__pycache__`.
- **Plugins' Python packages** are installed at runtime into `data/plugin-data/<id>/.python`, as
  outside Docker. They persist with the data and need the network the first time.
- **Health check:** `GET http://127.0.0.1:8000/manifest.webmanifest` from inside the container,
  which needs no sign-in on loopback.

## Networks

Compose publishes **no ports**: the tunnel is the only way in. Docker's published ports bypass the
host's firewall (ufw); if you ever publish one, bind it to `127.0.0.1`.

| Network | Who is on it | Why |
|---|---|---|
| `tunnel` | Synapse, cloudflared | the tunnel's requests; Synapse's own lookups on the web |
| `models` (`internal`) | Synapse, LocalAI | suggestions; no way out to the internet, and the tunnel cannot reach LocalAI (it has no authentication) |
| `downloads` | LocalAI | installing backends (and models, if you let LocalAI download them) |
| `updates` (`internal`) | Synapse, the updater | Update Now; nothing else can reach the updater, which has the Docker socket |
| `updater-web` | the updater | `git ls-remote` for the branch's newest commit |

Cloudflare limits a request through the tunnel to 100 MB (free plan), so a PDF added to a notes
folder is refused over 90 MB (`MAX_PDF_BYTES`).

## Two libraries on one server

Each Synapse instance needs its own service, data folder, public hostname (`--public-url`) and
therefore its own passkeys, which belong to a hostname. Keep one LocalAI for all of them: two would
each load the model into GPU memory. For a second instance, add a service like `synapse` with its
own `SYNAPSE_DATA`, `--public-url`, and a tunnel network of its own shared with cloudflared. Then
add a route for its hostname to `http://<service>:8000`. Joining the `models` network gives it the
same LocalAI. Separate tunnel networks keep the instances from reaching each other. Even on a shared
network, every request between them would need a sign-in. One updater can update them all: list
the services in `UPDATER_SERVICES` and put each on the `updates` network.

Keep a server's own setup (more instances, a published LocalAI port, real hostnames) out of the
repository: in a `compose.override.yaml` next to `compose.yaml` (git ignores it and Compose reads
it), or in a folder of its own with its own `compose.yaml` and `.env` that builds from GitHub
(`SYNAPSE_SOURCE`). Keeping the library out of a checkout means nothing run there, such as
`python server.py` while developing, can open it.

## Backups and moving back

- **Back up the whole data folder** from the host, `pdfs/` included: Synapse's own backups
  (Settings → Backups) leave out the PDFs and `auth.db`. Stop the container first
  (`docker compose stop synapse`) for a consistent copy.
- **Moving back** to `python server.py --public-url …`: stop the stack, run Synapse from a checkout
  of the same version (so neither side migrates the databases in the other's back), and point the
  tunnel's route at `localhost:8000` again.

## When something is wrong

- **403 "Requests for host 'synapse:8000' are not accepted"**: the route rewrites the Host. Clear
  "HTTP Host Header" in the route (or set it to the public name).
- **The container restarts and the log says "dubious ownership" or "Permission denied"**:
  `SYNAPSE_UID`/`SYNAPSE_GID` are not the data folder's owner.
- **Settings → Autocompletion lists the model, but suggestions fail with "backend not found"** (or
  similar): LocalAI's backend is missing. Install it and restart LocalAI (step 3 of
  [LocalAI](#localai-for-autocompletion)); `docker compose logs localai` shows what it tried.
- **`could not select device driver "nvidia"`**: install the NVIDIA Container Toolkit, run
  `sudo nvidia-ctk runtime configure --runtime=docker` and restart Docker.
- **From the host**, `curl http://<container-ip>:8000/api/items` answers 403 (the Host is the
  container's IP), and with `-H 'Host: 127.0.0.1'` 401: the host is not "this computer". Use
  `docker compose exec synapse …` for what needs this computer.

Tests: `tests/test_container.py` (`--container`, the guard behind a tunnel container, local
services), `tests/plugins/test_http.py` and `tests/plugins/test_autocompletion.py` (local services
in `plugin.http` and Autocompletion).

## Offsite backups

The image includes rclone 1.76.0. In Settings → Backups choose **This computer + remote (rclone)**, select a
provider, enter the connection details and folder, and save. For Google Drive, OneDrive or
Dropbox, register a Web application with the redirect URI shown in Settings, enter its application
credentials there, then use **Connect account**. Authorization takes place in your browser and
returns to Synapse's public HTTPS address. No command needs to be run inside Docker.

For FTP/FTPS, WebDAV or S3 servers using a private CA or self-signed certificate, upload the
trusted PEM certificate/bundle under **Trusted certificate**, then save and test the connection.
The file stays on the data volume and applies only to that backup connection; no image rebuild
or change to the container's system certificate store is needed. Keep the original certificate
separately, since remote connection files are excluded from backup archives.

Use **Test connection** to check upload, download and deletion. Synapse stores configuration and
tokens under `/data/backup-remote/`, on the existing persistent data volume, so a container rebuild
keeps the connection. These credentials are omitted from backup archives and masked in Settings.
Local archives stay under `/data/backups/` unless a different writable folder is selected;
failed uploads are retried while the server is running. SFTP/WebDAV targets must be reachable
from the Synapse container. See [storage](storage.md#remote-storage-with-rclone) for provider
requirements, retention, error handling and recovery on a fresh server.
