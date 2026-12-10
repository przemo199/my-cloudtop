# Security Policy & Public Repository Hardening (`my-cloudtop`)

This repository is designed to be **safe to host publicly on GitHub** while declaratively managing a personal Oracle Cloud Infrastructure (OCI) Always Free NixOS Cloudtop.

## Security Architecture

- **Zero plaintext secrets in Git:** `.gitignore` is allowlist-first (`*` ignored by default). Local commits are guarded by `.githooks/pre-commit` (`bun run hooks:install`) and CI runs `bun run secrets:scan` + `bun run secrets:check` on every PR and push.
- **Zero IPs or OCIDs in public GitHub Actions logs:**
  - All identifying Pulumi stack outputs (`publicIp`, `privateIp`, `vaultId`, `masterKeyId`, `instanceId`, `vcnId`, `subnetId`, `nsgId`, `region`, `availabilityDomain`, `assetsBucketName`), NSG SSH/Mosh source CIDRs, instance metadata OCIDs/SSH keys, and OCI provider private keys are marked `pulumi.secret(...)`.
  - `bootstrap-deploy.yml` omits IPs and OCIDs from `$GITHUB_STEP_SUMMARY` whenever `github.event.repository.private != true`.
  - `ci-export-sops.ts` masks all sensitive environment variables with `::add-mask::`.
  - Locally, `bun run vault:bootstrap` and `bun run ssh:config` auto-discover Vault/Key OCIDs and Reserved Public IP directly from your OCI account (zero CLI flags needed).
- **Supply-chain & CI isolation:**
  - All third-party GitHub Actions are pinned to immutable 40-character commit SHAs with `persist-credentials: false`, explicit `permissions: { contents: read }`, and `timeout-minutes`.
  - SOPS binary downloads are verified with a pinned SHA256 checksum prior to execution.
  - `infra.yml` blocks untrusted public fork PRs from executing Pulumi (`head.repo.full_name == github.repository`).
  - Deployment jobs (`infra.yml` apply, `build-nixos-image.yml`, `bootstrap-deploy.yml`) are scoped to the `production` GitHub Environment.
- **VM & Container hardening:**
  - `DOCKER-USER` iptables rules drop all container traffic to OCI IMDS (`169.254.169.254/32`), preventing Docker workloads from stealing VM Instance Principal credentials.
  - `cloudtop-nixos-sync` pins GitHub's official Ed25519 host key (`StrictHostKeyChecking=yes`) in the read-only Nix store.
  - Komodo (`9120`), T3 Code (`3773`), and XRDP (`3389`) bind strictly to `127.0.0.1` and Komodo refuses to start until OCI Vault secret `komodo-env` is synced.
  - SSH is key-only with `PermitRootLogin = "no"` and `fail2ban` enabled from boot #1.

---

## Mandatory GitHub Settings Before Making This Repo Public

Because the NixOS VM automatically pulls `main` every 15 minutes (`cloudtop-nixos-sync`) and `infra.yml` deploys on merge to `main`, **configure these free GitHub protections before flipping visibility to Public**:

1. **Protect `main` (Settings → Rules → Rulesets → New branch ruleset):**
   - Target branch: `main`
   - Enable: **Restrict deletions**, **Block force pushes**, **Require a pull request before merging** (or restrict push access strictly to the repo owner), and **Require status checks to pass** (`Typecheck, Tests & Secret Hygiene`, `Evaluate NixOS aarch64 Flake`).
   - **Never** enable auto-merge on Dependabot or external PRs.
2. **Protect the `production` Environment (Settings → Environments → `production`):**
   - Enable **Required reviewers** and add yourself (prevents any workflow dispatch or merge from applying to OCI without your explicit click).
   - Under **Deployment branches and tags**, select **Selected branches and tags** → `main` only.
3. **Restrict Fork PR Workflows (Settings → Actions → General → Fork pull request workflows):**
   - Select **Require approval for all outside collaborators** (prevents untrusted forks from consuming your Actions runners).
4. **Enable GitHub Code Security (Settings → Code security):**
   - Enable **Secret scanning**, **Push protection**, and **Dependabot alerts**.
5. **Install the Local Pre-Commit Hook:**
   ```powershell
   bun run hooks:install
   ```

---

## Public Repo Secret Storage Options

Both approaches are supported natively by all workflows:

1. **GitHub Secrets Only (Maximum Hygiene for Public Repos):**
   - Keep `config/oci.enc.env` **local only** (do not commit it to the public repo; add `config/oci.enc.env` to `.git/info/exclude` locally or delete it after configuring GitHub).
   - Store your OCI/Pulumi secrets directly inside GitHub **Settings → Environments → `production` → Environment secrets** (plus `CLOUDTOP_GITHUB_REPO` / non-secret toggles in Environment variables).
   - Benefit: Zero encrypted credential blobs ever enter public Git history (eliminates "harvest now, decrypt later" exposure).
2. **SOPS + `age` (`config/oci.enc.env` Committed):**
   - Commit SOPS-encrypted `config/oci.enc.env` (AES-256-GCM + X25519 `age`) and store only **1** secret (`SOPS_AGE_KEY`) in the `production` GitHub Environment.
   - Guarded locally by `.githooks/pre-commit` and in CI by `bun run secrets:check` + `bun run secrets:scan`.
   - If you ever suspect `SOPS_AGE_KEY` was compromised, immediately rotate **all** credentials listed below (not just the `age` key, because old ciphertext remains in public Git history).

---

## Incident Response / Credential Rotation

If any secret is ever accidentally committed or exposed:
1. **OCI API Key:** OCI Console → My Profile → API Keys → Delete compromised key & generate a new one.
2. **OCI Customer Secret Key (S3):** OCI Console → My Profile → Customer Secret Keys → Delete & re-create (`bun run setup` / update secrets).
3. **Pulumi Passphrase:** Run `pulumi stack change-secrets-provider passphrase` locally with a fresh random passphrase.
4. **OCI Vault Runtime Secrets:** Run `bun run vault:bootstrap -- --rotate`, then `ssh cloudtop "sudo systemctl start cloudtop-vault-sync && sudo systemctl restart cloudtop-komodo"`.
5. **Age Key (if using SOPS):** Generate a new keypair with `age-keygen`, update `.sops.yaml`, run `sops updatekeys config/oci.enc.env`, and replace `SOPS_AGE_KEY` in GitHub.

## Reporting a Vulnerability

Please report security issues privately via **GitHub Security Advisories** (*Security → Advisories → Report a vulnerability*) rather than opening a public issue.
