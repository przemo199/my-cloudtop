# AGENTS.md — Operating Guide for AI Agents (`my-cloudtop`)

This repository declaratively manages a personal **Oracle Cloud Infrastructure (OCI)** Always Free **NixOS ARM64 (`aarch64-linux`) Cloudtop**.

## Non-Negotiable Safety Rules

1. **Never commit plaintext credentials, keys, OCIDs, or live state.**
   - `.gitignore` is **allowlist-first** (`*` ignored by default). If you add a new tracked root file or directory, you must allowlist it intentionally in `.gitignore`.
   - OCI/Pulumi credentials live **encrypted** in `config/oci.enc.env` (via `sops` + `age`, configured in `.sops.yaml`). Never commit an unencrypted `config/oci.enc.env`, a plaintext `.env`, or an `AGE-SECRET-KEY-` private key. Always run `bun run secrets:check` / `bun test` before committing.
   - Never hardcode tenancy/user/compartment OCIDs, private keys, passphrases, SSH keys, or personal IPs in `infra/`, `nixos/`, `scripts/`, or `.github/`. Runtime VM secrets live in OCI Vault and are fetched via Instance Principal.
   - **Public-repo safety:** Keep all identifying Pulumi outputs/inputs (`publicIp`, `vaultId`, `masterKeyId`, `sshAllowedCidr`, `privateKey`, etc.) wrapped in `pulumi.secret(...)`, keep every third-party GitHub Action pinned to an immutable 40-char commit SHA with `persist-credentials: false`, and run `bun run secrets:scan` before committing.
2. **Respect Always Free cost guardrails in `infra/`.**
   - `oci.kms.Vault` **must** stay `vaultType: "DEFAULT"` (`VIRTUAL_PRIVATE` bills hourly).
   - `oci.kms.Key` **must** stay `protectionMode: "SOFTWARE"` ($0/mo).
   - Compute stays `VM.Standard.A1.Flex` (`<= 4` OCPUs, `<= 24` GB RAM) and `bootVolumeGb + dataVolumeGb <= 200` GB unless the user explicitly approves paid upgrades.
   - Keep `protect: config.protectCritical` on the VM, 120 GB `/data` Block Volume, Vault, Master Key, and Assets Bucket.
3. **Use Pulumi for infrastructure lifecycle; use `oci-mcp-server` for inspection.**
   - [`oci-mcp-server`](https://www.npmjs.com/package/oci-mcp-server) (installed from npm) is read-only by default (`OCI_MCP_ALLOW_MUTATIONS=false`) and intentionally forbids `TERMINATE`/`DELETE` and plaintext Vault secret retrieval.

## Repository Map

- `infra/` — Pulumi (`runtime: bun`, TypeScript, `@pulumi/oci`) provisioning VCN, NSG, Standard Default Vault + software key, Instance Principal IAM, Assets/Backups bucket, Always Free Ubuntu ARM64 VM for `nixos-anywhere` by default (optional custom NixOS `.qcow2` image import when `CLOUDTOP_USE_CUSTOM_IMAGE=true`), A1.Flex VM, and 120 GB `/data` volume.
- `oci-mcp-server` (npm dependency in root `package.json`) — Standalone runtime-agnostic OCI MCP server (`bun run --silent mcp:oci`, `npx -y oci-mcp-server`, `bunx oci-mcp-server`; source at `przemo199/oci-mcp-server`, 31 tools across 8 toolsets). Auto-authenticates via env vars / optional SOPS dotenv / `~/.oci/config` locally or Instance Principal on OCI VMs, and provides shared OCI auth helpers wrapped by `scripts/src/oci-auth.ts`.
- `nixos/` — Declarative NixOS `aarch64-linux` flake (`nixos/flake.nix`) containing `nixosConfigurations.cloudtop` (with `disko` boot-disk layout in `modules/disko-oci.nix`, Ferron Rust reverse proxy in `modules/ferron.nix`, and decoupled zero-downtime public app deployment in `modules/apps-deploy.nix` + zero-dependency Nix-store-pinned `scripts/cloudtop-app-deploy.ts`) plus optional `packages.aarch64-linux.oci-image` (`qcow-efi` custom image).
- `scripts/` — Bun TypeScript utilities (`setup.ts`, `doctor.ts`, `pre-commit.ts`, `sops-env.ts`, `sops-init.ts`, `oci-auth.ts`, `bootstrap-state-bucket.ts`, `check-a1-ready.ts`, `oci-bootstrap-helpers.ts`, `vault-bootstrap.ts`, `vault-app.ts`, `ssh-config.ts`, `vm-install-nixos.ts`, `pulumi-runner.ts`, `oci-vault-sync.ts`, `ci-export-sops.ts`).
- `templates/nix-app/` — Starter `flake.nix`, `cloudtop-app.json`, and GitHub Actions caller workflow for deploying standalone public apps onto the Cloudtop.
- `.github/workflows/` — CI validation (`ci.yml`), one-click chained bootstrap (`bootstrap-deploy.yml`, defaults to `nixos-anywhere` with ephemeral SSH key), manual opt-in ARM64 NixOS image builder (`build-nixos-image.yml`), Pulumi preview/apply (`infra.yml`), automated A1.Flex capacity retry (`retry-launch-vm.yml`), and reusable public app deploy workflow (`reusable-deploy-app.yml`).

## Common Commands

```bash
bun run setup            # Interactive guided Day-1 wizard (age/sops, OCI compartment, S3 key, bucket, SSH, gh secret)
bun run doctor           # Validate local toolchain, SOPS config schema, pre-commit hook, and git secret hygiene
bun run hooks:install    # Activate local .githooks/pre-commit secret leak blocker
bun run secrets:init     # Generate local age key (outside repo) & initialize config/oci.enc.env
bun run secrets:edit     # Edit config/oci.enc.env in your editor (auto-re-encrypts on save)
bun run secrets:check    # Verify config/oci.enc.env has zero plaintext values
bun run secrets:scan     # Scan all repo files for leaked private keys, OCIDs, tokens, or SSH keys
bun run infra:bootstrap  # Idempotently create the private OCI Pulumi state bucket & print OCI_NAMESPACE
bun run vault:bootstrap      # Populate github-deploy-key, komodo-env, and restic-env in OCI Vault (+ GitHub Deploy Key)
bun run vault:app-deploy-key # Generate restricted appdeploy SSH keypair & save pubkey in OCI Vault
bun run vault:app-secret     # Push per-app dotenv secrets into OCI Vault as app-<name>-env
bun run ssh:config       # Write `cloudtop` + tunnel aliases into ~/.ssh/config using Reserved Public IP
bun run vm:install-nixos # Convert fresh OCI Ubuntu ARM64 VM into NixOS (#cloudtop) via nixos-anywhere (Nix/WSL2/Docker)
bun run typecheck        # Strict TypeScript check across infra/ and scripts/
bun test                 # Unit tests (config guardrails, SOPS verification, MCP safety, SSH config, .gitignore)
bun run infra:preview    # Decrypt config/oci.enc.env in memory & preview Pulumi changes
bun run infra:up         # Decrypt config/oci.enc.env in memory & apply Pulumi changes
bun run --silent mcp:oci # Run the installed oci-mcp-server npm package over clean stdio
```

On the Cloudtop VM itself:
```bash
sudo systemctl start cloudtop-vault-sync   # Refresh secrets from OCI Vault into /run/cloudtop-secrets
sudo systemctl start cloudtop-nixos-sync   # Pull latest main & run nixos-rebuild switch
sudo systemctl start cloudtop-restic-backup # Run encrypted /data backup on demand
sudo cloudtop-app-deploy list               # List deployed public Nix apps, ports, domains & closures
sudo cloudtop-app-deploy rollback <name>    # Instant rollback of an app to its previous Nix closure
```
