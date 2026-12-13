# my-cloudtop

Declarative **Oracle Cloud Infrastructure (OCI)** Always Free **NixOS ARM64 (`aarch64-linux`) Cloudtop** — managed with **Bun + TypeScript**, **Pulumi** (self-managed OCI Object Storage state, no Pulumi Cloud account), **`sops` + `age`** encrypted repo secrets (just 1 GitHub Secret), the standalone [**`oci-mcp-server`**](https://www.npmjs.com/package/oci-mcp-server) npm package, **OCI Vault + Instance Principal**, **T3 Code + Antigravity**, **Docker + Komodo**, **XFCE + XRDP + Chromium/Playwright**, and daily encrypted **`restic`** backups.

---

## Architecture Overview

| Layer | Choice | Notes |
| :--- | :--- | :--- |
| **Compute & IP** | `VM.Standard.A1.Flex` (default 2 OCPU / 12 GB RAM, up to 4 / 24) + **Free Reserved Public IP** | Always Free Ampere ARM64 (upgrade to PAYG later if Free Tier capacity is full; stays $0/mo within Always Free limits) |
| **Storage (200 GB Free)** | 80 GB boot volume + **120 GB protected `/data` volume** | Repos, Docker layers, Komodo data, `~/.t3`, and `~/.gemini` live on `/data` so OS rebuilds never lose state |
| **OS & Toolchains** | **NixOS 26.11 (`aarch64-linux`)** + `nixpkgs-unstable` toolchains | Installed directly via **`nixos-anywhere` + `disko`** on Always Free OCI Ubuntu ARM64 (zero custom-image quota needed; optional legacy `.qcow2` custom image via `CLOUDTOP_USE_CUSTOM_IMAGE=true`); includes newest **Java, Kotlin (+ JetBrains `kotlin-toolchain`), Rust, Bun, Node 24, Python (+ `uv`), `t3`, and `agy`** |
| **IaC & State** | **Pulumi (`runtime: bun`, TypeScript)** | Self-managed state in Always Free OCI Object Storage (zero Pulumi Cloud account); `protect: true` on VM, `/data` volume, Vault, and Reserved IP |
| **Repo Secrets** | **`sops` + `age`** (`config/oci.enc.env`) | Encrypted in Git; decrypted strictly in memory locally & in CI using a **single GitHub Secret (`SOPS_AGE_KEY`)** |
| **VM Secrets** | **OCI Standard Default Vault (`SOFTWARE` key)** | **$0/mo Always Free**; fetched into RAM-only `/run/cloudtop-secrets/` via **Instance Principal** (zero static OCI keys or `age` keys on VM disk) |
| **Agent OCI Control** | Standalone [**`oci-mcp-server`**](https://www.npmjs.com/package/oci-mcp-server) npm package | Runtime-agnostic (Node.js >= 20, Bun, Deno), 31 tools across 8 toolsets; read-only by default; auto-authenticates via `config/oci.enc.env`/`~/.oci/config` locally and **Instance Principal** on the VM |
| **Phone & Remote Access** | **T3 Code (`t3 up`)** + hardened key-only SSH + Mosh | Only TCP `22`, UDP `60000–60010` (Mosh), and ICMP PMTUD open in OCI NSG; T3 (`3773`), Komodo (`9120`), and XRDP (`3389`) stay bound to `127.0.0.1` |
| **Public Nix Apps & Proxy** | **Ferron 2.8 (Rust)** + decoupled `cloudtop-app-deploy` | Public apps push ARM64 Nix closures from their own CI over restricted SSH (`appdeploy`), run as runtime systemd units in `/run/systemd/system/` (zero downtime on `nixos-rebuild switch`), store persistent state on `/data/apps/<name>/state`, and get automatic Let's Encrypt HTTPS via Ferron (`SIGHUP` live reload) |
| **Container Apps** | **Docker + Compose + Komodo** | Komodo manages GitHub-hosted Docker apps, host CPU/RAM/disk metrics (`/data`), alerts, and persistent web terminals |
| **Repo → Cloud Sync** | **Hybrid** | GitHub Actions runs Pulumi (`preview` on PR, `apply` on merge to `main`); the NixOS VM pulls its own `nixos/` flake updates from `main` (no SSH keys in GitHub) |
| **Backups** | Daily encrypted **`restic`** → OCI Object Storage | Backs up `/data/projects`, `/data/apps`, `/data/t3/state`, `/data/antigravity/gemini`, and `/data/komodo` |

---

## How to Create and Deploy This Server (Automated Walkthrough)

> **Works on 100% Free Tier Accounts by Default (`nixos-anywhere`):**
> By default (`CLOUDTOP_USE_CUSTOM_IMAGE=false`), `my-cloudtop` launches an official Always Free OCI **Canonical Ubuntu 24.04 ARM64** platform image and automatically converts the boot disk into declarative NixOS (`#cloudtop`) via **`nixos-anywhere` + `disko`** (never touching the 120 GB `/data` volume) — requiring **zero** `custom-image-count` quota and **zero** PAYG upgrade.
>
> If you prefer the optional custom NixOS `.qcow2` image build/import flow, enable **`CLOUDTOP_USE_CUSTOM_IMAGE=true`** (or check `use_custom_image` when dispatching `bootstrap-deploy.yml`). Note that OCI custom image import requires a non-zero `custom-image-count` quota (available on **Pay-As-You-Go (PAYG)** accounts or during a **30-day Free Trial**); on PAYG, staying within Always Free limits still costs **$0/mo** (and unlocks priority A1 capacity and disables 7-day idle reclamation), and setting `CLOUDTOP_KEEP_CUSTOM_IMAGE=false` post-launch deletes the ~3 GB custom image cleanly.

Only **one** manual step is required in the Oracle Cloud Console (creating your initial API Key). Everything else — compartment, Customer Secret Key, Object Storage state bucket, SSH key, `sops` + `age` encryption, GitHub repo + secrets, Phase 1 foundation → Phase 2 VM launch + `nixos-anywhere` install, OCI Vault secrets, and `~/.ssh/config` aliases — is automated.

### Step 1 — Create Your Initial OCI API Key (One-Time in OCI Console)

In the **OCI Console** (in your target region, e.g. `eu-frankfurt-1`):
1. Click your Profile icon → **My Profile → API Keys → Add API Key** → *Generate API Key Pair*.
2. Download the private key `.pem` **outside this repository** (e.g. `C:\Users\<YOU>\.oci\oci_api_key.pem`).
3. Click **Add** and keep the 6-line **Configuration File Preview** (`user=...`, `fingerprint=...`, `tenancy=...`, `region=...`) handy — you'll paste it straight into `bun run setup`.

---

### Step 2 — Install Tools & Run the Guided Setup Wizard (`bun run setup`)

```powershell
# 1. Install sops, age, and (recommended) GitHub CLI — restart terminal afterward
winget install Mozilla.SOPS
winget install FiloSottile.age
winget install GitHub.cli          # Optional: automates private repo, SOPS_AGE_KEY, and deploy key
# Optional: winget install Pulumi.Pulumi (only needed if you also want local previews/applies)

# Optional: sign into GitHub CLI once so setup can create your private repo & secrets automatically
gh auth login

# 2. Install Bun workspace dependencies
bun install

# 3. Run the all-in-one interactive setup wizard
bun run setup
```

`bun run setup` automatically:
1. Generates your `age` keypair at `%APPDATA%\sops\age\keys.txt` (**outside** this repo) and writes the public key to [.sops.yaml](.sops.yaml).
2. Reads `~/.oci/config` or your pasted OCI Console snippet and base64-encodes your `.pem` key.
3. Creates (or reuses) a dedicated `my-cloudtop` compartment in OCI.
4. Creates an OCI Customer Secret Key (S3 credentials) via OCI API.
5. Auto-discovers your `OCI_NAMESPACE` and creates your private, versioned `my-cloudtop-state` Object Storage bucket.
6. Generates `~/.ssh/id_ed25519` (if missing), detects your public IP for `CLOUDTOP_SSH_ALLOWED_CIDR`, and creates a strong random `PULUMI_CONFIG_PASSPHRASE`.
7. Validates everything with Zod and writes SOPS-encrypted `config/oci.enc.env` (zero plaintext files in the repo).
8. Optionally creates your private GitHub repo (`gh repo create --private`) and uploads **`SOPS_AGE_KEY`** (`gh secret set`).

> **Back up your `age` private key!** Save `C:\Users\<YOU>\AppData\Roaming\sops\age\keys.txt` in your password manager.

---

### Step 3 — Commit, Push & Run the One-Click Deployment Workflow

```powershell
bun run doctor
git add .
git status   # verify config/oci.enc.env + .sops.yaml appear and NO plaintext .env or .pem files appear
git commit -m "Initial my-cloudtop OCI + NixOS setup"
git push -u origin main
```

Then run the chained all-in-one workflow in GitHub:
- **GitHub UI:** **Actions → `Bootstrap & Deploy Cloudtop (All-in-One)` → Run workflow**
- **Or via CLI:**
  ```powershell
  gh workflow run bootstrap-deploy.yml
  ```

This single workflow automates deployment end-to-end:
1. **Phase 1:** Provisions VCN, NSG, Standard Default Vault (`SOFTWARE` key, $0/mo), Instance Principal IAM, `my-cloudtop-assets` bucket, and protected 120 GB `/data` Block Volume.
2. **Phase 1.5 (Opt-In Only — skipped by default):** Only runs if you check `use_custom_image=true`; builds and uploads the legacy NixOS ARM64 UEFI `.qcow2` image.
3. **Phase 2:** Launches your **2 OCPU / 12 GB RAM / 80 GB boot** Ampere VM + 120 GB `/data` volume + **free static Reserved Public IP**, generates a **one-time ephemeral SSH keypair** in runner memory (zero static SSH keys stored in GitHub!), and runs **`nixos-anywhere`** (`--flake ./nixos#cloudtop --build-on remote`) to convert the Ubuntu ARM64 boot disk into NixOS (leaving only your permanent `CLOUDTOP_SSH_PUBLIC_KEY` authorized via OCI Instance Metadata once NixOS boots).

> **Restricted Home-IP SSH CIDR (`CLOUDTOP_SSH_ALLOWED_CIDR=YOUR.IP/32`):** If you locked port 22 strictly to your workstation IP, the GitHub runner cleanly skips the CI `nixos-anywhere` step — just run **`bun run vm:install-nixos`** from your workstation right after Phase 2 finishes (auto-discovers your Reserved Public IP and automatically uses native `nix`, Windows **WSL2**, or **Docker `nixos/nix`**).
>
> **Free Tier capacity tip:** If Phase 2 hits *Out of host capacity*, the included **`Auto-Retry Cloudtop VM Launch (A1.Flex Capacity)`** workflow (`.github/workflows/retry-launch-vm.yml`) probes capacity across all Availability Domains every 15 minutes, launches the VM the moment a slot opens, and automatically runs `nixos-anywhere` (no-oping once live). Alternatively, upgrading your OCI account to **Pay-As-You-Go** keeps Always Free resources at **$0/mo** with priority A1 capacity and no 7-day idle reclamation.

---

### Step 4 — Populate OCI Vault Secrets & Configure Local SSH Aliases

Both commands **auto-discover** your Vault OCID, Master Key OCID, and Reserved Public IP directly from your OCI account (no flags needed — even on a **public** repository where CI logs & summaries redact all IPs and OCIDs):

```powershell
# 1. Auto-generate and push `github-deploy-key` (+ GitHub read-only Deploy Key if private),
#    `komodo-env`, and `restic-env` directly into OCI Vault (never touching repo disk).
#    Save the printed Komodo admin password and RESTIC_PASSWORD in your password manager!
bun run vault:bootstrap

# 2. Add `cloudtop` + tunnel aliases to ~/.ssh/config (auto-discovers Reserved Public IP from OCI!)
bun run ssh:config
```

*(Also set `CLOUDTOP_ENABLE_INSTANCE=true` in your GitHub `production` Environment variables or `config/oci.enc.env` so future `infra.yml` runs keep the VM enabled. If you opted into `CLOUDTOP_USE_CUSTOM_IMAGE=true`, also set `CLOUDTOP_KEEP_CUSTOM_IMAGE=false` post-launch to delete the ~3 GB custom image for strictly $0/mo Always Free operation.)*

---

### Step 5 — First Login, Phone Pairing & Accessing Services

1. **SSH in & trigger immediate Vault + NixOS sync** (so the VM pulls your private repo with the new deploy key and finishes switching into `nixosConfigurations.cloudtop`):
   ```powershell
   ssh cloudtop "sudo systemctl start cloudtop-vault-sync && sudo systemctl start cloudtop-nixos-sync"
   ssh cloudtop "journalctl -u cloudtop-nixos-sync -f"
   ```
2. **Pair your phone with T3 Code + sign in to Antigravity:**
   ```bash
   ssh cloudtop
   t3 up
   ```
   - Open T3 Code → **Settings → Providers → Antigravity** → complete Google OAuth sign-in.
   - *(Direct tunnel without relay)*: `ssh -N cloudtop-t3` → `http://localhost:3773`.
   - *(Optional standalone terminal CLI)*: run `agy` once over SSH to sign in.
   - Session state persists on `/data/t3/state` and `/data/antigravity/gemini`.
3. **Open Komodo server & Docker GitOps dashboard:**
   ```powershell
   ssh -N cloudtop-komodo
   # Open http://localhost:9120 (login: admin / password saved from Step 4)
   ```
4. **Open Remote XFCE + Chromium Cloudtop Desktop:**
   ```powershell
   # First time only (XRDP uses PAM password auth; SSH stays key-only):
   ssh cloudtop "sudo passwd cloudtop"

   # Start RDP tunnel and connect Windows Remote Desktop (mstsc) to localhost:3389:
   ssh -N cloudtop-rdp
   ```
   *(Or run `ssh -N cloudtop-tunnels` to forward T3 `3773`, Komodo `9120`, and XRDP `3389` all at once!)*
5. **VS Code / Antigravity IDE Remote-SSH:** Connect directly to host **`cloudtop`** and open `/data/projects`.

---

## Day-2 Operations & Sync

| Task | How to do it |
| :--- | :--- |
| **Change OCI infra** (NSG rules, ports, etc.) | Edit `infra/`, open a PR (`infra.yml` runs `pulumi preview`), merge to `main` (`infra.yml` runs `pulumi up`). Or run `bun run infra:preview` / `bun run infra:up` locally. |
| **Change NixOS config / packages / services** | Edit `nixos/`, push to `main`. The VM auto-pulls every 15 minutes — or run `ssh cloudtop "sudo systemctl start cloudtop-nixos-sync"` for an instant rebuild. |
| **Update Java / Kotlin / Rust / Bun / Python to newest** | Run `nix flake update` inside `nixos/`, commit `flake.lock`, and push to `main`. |
| **Update OCI / Pulumi secrets** | Run `bun run secrets:edit`, save, commit `config/oci.enc.env`, and push to `main`. |
| **Rotate OCI Vault secrets** (`github-deploy-key`, `komodo-env`, `restic-env`) | Run `bun run vault:bootstrap -- --rotate`, then `ssh cloudtop "sudo systemctl start cloudtop-vault-sync"`. |
| **Run an encrypted backup on demand** | `ssh cloudtop "sudo systemctl start cloudtop-restic-backup"` |
| **Expose public web apps (Ferron HTTP/HTTPS)** | Set `CLOUDTOP_EXPOSE_WEB=true` (opens TCP 80/443 in OCI NSG for HTTPS domains) and/or `CLOUDTOP_EXPOSE_APP_PORTS=true` (opens TCP 8080–8099 in OCI NSG for direct `http://<IP>:<port>` hosting without a custom domain). Run `bun run vault:app-deploy-key -- --gh-repo <owner>/<app>`, upload per-env secrets (`app-<name>-preview-env`, `app-<name>-env`) via `bun run vault:app-secret`, and point your app workflow at `.github/workflows/reusable-deploy-app.yml` (starter in `templates/nix-app/` works on both **private** and public repos: auto-deploys `preview` on push and promotes the exact live preview Nix closure to `production` via manual `workflow_dispatch`). |

---

## Hosting This Repo Publicly on GitHub

This repository is hardened for public hosting (see [SECURITY.md](SECURITY.md) for the complete checklist):
- **Zero IPs or OCIDs in public CI logs:** All identifying Pulumi outputs, NSG CIDRs, and instance metadata are marked `pulumi.secret(...)`; `bootstrap-deploy.yml` omits IPs/OCIDs from public job summaries.
- **Supply-chain & fork-PR isolation:** All GitHub Actions are pinned to immutable 40-char commit SHAs with `persist-credentials: false`, Dependabot updates them weekly, `infra.yml` blocks untrusted fork PRs, and deploy jobs target the `production` GitHub Environment.
- **Commit-time secret guard:** Run `bun run hooks:install` once locally (`bun run setup` enables it automatically) so `.githooks/pre-commit` blocks accidental commits of plaintext `.env`, keys, real OCIDs, or unencrypted `config/oci.enc.env`.
- **Before flipping visibility to Public:** Configure a **Branch Ruleset on `main`** (require PR/owner-only push, block force push), add **Required Reviewers** + `main`-only branch rule on the **`production` Environment**, and enable **GitHub Secret Scanning & Push Protection** (all free on public repos).

---

## Registering the Standalone OCI MCP Server (`oci-mcp-server`)

Installed from npm ([`oci-mcp-server`](https://www.npmjs.com/package/oci-mcp-server), source at [`przemo199/oci-mcp-server`](https://github.com/przemo199/oci-mcp-server)) — works on **Node.js (>= 20)**, **Bun**, and **Deno**, locally (via env vars, optional in-memory SOPS dotenv, or `~/.oci/config`) or directly on the Cloudtop (via Instance Principal):
- **From this repo (clean stdio for MCP clients):** `bun run --silent mcp:oci` (pass CLI flags after `--`, e.g. `bun run --silent mcp:oci -- --toolsets core,compute,network,storage,cost`)
- **Anywhere with Node.js:** `npx -y oci-mcp-server`
- **Anywhere with Bun:** `bunx oci-mcp-server`
- **Selectable toolsets (31 tools across 8 toolsets):** Filter loaded tools with `--toolsets` or `OCI_MCP_TOOLSETS` (`core,compute,network,storage,security,monitoring,cost,cloud`). On the Cloudtop VM itself, Instance Principal stays intentionally least-privilege (compute, capacity reports, network, volumes, buckets, vaults, limits); run locally with your OCI user API key for full tenancy/billing audits.
- **Default safety:** Read-only (`OCI_MCP_ALLOW_MUTATIONS=false`). Set `OCI_MCP_ALLOW_MUTATIONS=true` only when you want agents to run guarded non-destructive actions (`START`, `SOFTSTOP`, `SOFTRESET`, `RESET`, volume backup, read-only PAR <= 24h). Destructive actions (`TERMINATE`/`DELETE`) and plaintext Vault reads are permanently disabled.
