#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";

export const APP_NAME_REGEX = /^[a-z][a-z0-9-]{1,31}$/;
export const DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const NIX_STORE_PATH_REGEX =
  /^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+._?-]+$/;
export const RELATIVE_PATH_REGEX = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/@-]+$/;
export const STATIC_ROOT_REGEX = /^(?:\.|(?!\/)(?!.*\.\.)[A-Za-z0-9._/@-]+)$/;
export const ENV_KEY_REGEX = /^[A-Z_][A-Z0-9_]*$/;
export const MEMORY_MAX_REGEX = /^\d+[KMG]$/;
export const HTTP_PATH_REGEX = /^\/[A-Za-z0-9/_.?=&+%*-]*$/;
export const CRON_NAME_REGEX = /^[a-z][a-z0-9-]{0,31}$/;
export const ON_CALENDAR_REGEX = /^[A-Za-z0-9*,./: _-]{3,64}$/;
export const ACME_EMAIL_REGEX = /^[^\s"'\\{}@]+@[^\s"'\\{}@]+\.[^\s"'\\{}@]+$/;
const VAULT_SECRET_REGEX = /^app-[a-z][a-z0-9-]{1,31}-env$/;
const ENV_NAME_REGEX = /^[a-z][a-z0-9-]{0,31}$/;

/** Ports reserved by the Cloudtop host itself (SSH, Ferron HTTP/HTTPS, XRDP, T3 Code, Komodo). */
export const RESERVED_APP_PORTS = new Set([22, 80, 443, 3389, 3773, 9120]);

export interface AppCronJob {
  name: string;
  onCalendar: string;
  path: string;
  method: "GET" | "POST";
}

interface BaseAppManifest {
  name: string;
  domains: string[];
  publicPort?: number;
  acmeEmail?: string;
  tls?: boolean;
  flakeRef?: string;
}

export interface ServiceAppManifest extends BaseAppManifest {
  type: "service";
  exec: string;
  args: string[];
  port: number;
  healthcheckPath: string;
  healthcheckTimeoutSeconds: number;
  vaultSecret?: string;
  env: Record<string, string>;
  memoryMax: string;
  setCfConnectingIp: boolean;
  blockExternalPaths: string[];
  cron: AppCronJob[];
}

export interface StaticAppManifest extends BaseAppManifest {
  type: "static";
  root: string;
}

export type AppManifest = ServiceAppManifest | StaticAppManifest;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Manifest field "${label}" must be a string.`);
  }
  return value;
}

function assertNoControlChars(value: unknown, label: string, maxLen?: number): string {
  const str = assertString(value, label);
  if (/[\r\n\0]/.test(str)) {
    throw new Error(`${label} must not contain newlines or NUL bytes.`);
  }
  if (maxLen !== undefined && str.length > maxLen) {
    throw new Error(`${label} must be at most ${maxLen} characters.`);
  }
  return str;
}

function assertIntegerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Manifest field "${label}" must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function assertBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Manifest field "${label}" must be a boolean.`);
  }
  return value;
}

function parseDomains(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Manifest field "domains" must be an array of hostnames.');
  }
  if (raw.length > 10) {
    throw new Error("at most 10 domains per app.");
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const normalized = assertString(raw[i], `domains[${i}]`).trim().toLowerCase();
    if (!DOMAIN_REGEX.test(normalized)) {
      throw new Error(
        `Invalid domain "${normalized}": must be a valid lowercase public DNS hostname (e.g. app.example.com).`,
      );
    }
    if (seen.has(normalized)) {
      throw new Error(`domains must not contain duplicates ("${normalized}").`);
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function parseCronJobs(raw: unknown): AppCronJob[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Manifest field "cron" must be an array.');
  }
  if (raw.length > 10) {
    throw new Error('Manifest field "cron" may contain at most 10 jobs.');
  }
  const seenNames = new Set<string>();
  const jobs: AppCronJob[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isPlainObject(entry)) {
      throw new Error(`Manifest field "cron[${i}]" must be an object.`);
    }
    const name = assertString(entry.name, `cron[${i}].name`);
    if (!CRON_NAME_REGEX.test(name)) {
      throw new Error("cron name must match ^[a-z][a-z0-9-]{0,31}$");
    }
    if (seenNames.has(name)) {
      throw new Error("cron job names must be unique within an app");
    }
    seenNames.add(name);

    const onCalendar = assertString(entry.onCalendar, `cron[${i}].onCalendar`);
    if (!ON_CALENDAR_REGEX.test(onCalendar)) {
      throw new Error("onCalendar must be a safe systemd OnCalendar expression");
    }

    const jobPath = assertString(entry.path, `cron[${i}].path`);
    if (!HTTP_PATH_REGEX.test(jobPath)) {
      throw new Error("cron path must start with / and contain only URL-safe characters");
    }

    const rawMethod = entry.method === undefined ? "GET" : entry.method;
    if (rawMethod !== "GET" && rawMethod !== "POST") {
      throw new Error(`cron[${i}].method must be "GET" or "POST".`);
    }

    jobs.push({ name, onCalendar, path: jobPath, method: rawMethod });
  }
  return jobs;
}

function parseBaseFields(record: Record<string, unknown>): BaseAppManifest {
  const name = assertString(record.name, "name");
  if (!APP_NAME_REGEX.test(name)) {
    throw new Error("app name must match ^[a-z][a-z0-9-]{1,31}$");
  }

  const domains = parseDomains(record.domains);

  let publicPort: number | undefined;
  if (record.publicPort !== undefined) {
    if (
      typeof record.publicPort !== "number" ||
      !Number.isInteger(record.publicPort) ||
      (record.publicPort !== 80 && (record.publicPort < 8080 || record.publicPort > 8099))
    ) {
      throw new Error("publicPort must be 80 or in the Ferron public app port range 8080-8099");
    }
    publicPort = record.publicPort;
  }

  let acmeEmail: string | undefined;
  if (record.acmeEmail !== undefined) {
    const trimmed = assertString(record.acmeEmail, "acmeEmail").trim();
    if (!ACME_EMAIL_REGEX.test(trimmed)) {
      throw new Error("acmeEmail must be a valid email address");
    }
    acmeEmail = trimmed;
  }

  const tls = record.tls === undefined ? undefined : assertBoolean(record.tls, "tls");
  const flakeRef =
    record.flakeRef === undefined ? undefined : assertNoControlChars(record.flakeRef, "flakeRef", 256);

  const hasDomains = domains.length > 0;
  const hasPublicPort = publicPort !== undefined;
  if (!hasDomains && !hasPublicPort) {
    throw new Error("specify at least one public domain or a publicPort (80 or 8080-8099)");
  }
  if (hasDomains && hasPublicPort) {
    throw new Error(
      "set either domains (HTTPS virtual host) or publicPort (direct IP:port HTTP), not both",
    );
  }
  if (hasPublicPort && tls === true) {
    throw new Error("automatic TLS requires a public domain; set tls=false when using publicPort");
  }

  return {
    name,
    domains,
    ...(publicPort !== undefined ? { publicPort } : {}),
    ...(acmeEmail !== undefined ? { acmeEmail } : {}),
    ...(tls !== undefined ? { tls } : {}),
    ...(flakeRef !== undefined ? { flakeRef } : {}),
  };
}

export function validateAppManifest(raw: unknown): AppManifest {
  if (!isPlainObject(raw)) {
    throw new Error("Manifest must be a JSON object.");
  }
  const type = raw.type === undefined ? "service" : raw.type;
  if (type !== "service" && type !== "static") {
    throw new Error(`Unsupported manifest type "${String(type)}". Expected "service" or "static".`);
  }

  const base = parseBaseFields(raw);

  if (type === "static") {
    const root = raw.root === undefined ? "." : assertString(raw.root, "root");
    if (!STATIC_ROOT_REGEX.test(root)) {
      throw new Error("root must be '.' or a relative path without '..'");
    }
    return {
      ...base,
      type: "static",
      root,
    };
  }

  const exec = assertString(raw.exec, "exec");
  if (!RELATIVE_PATH_REGEX.test(exec)) {
    throw new Error("exec must be a relative path inside the Nix store package (no .. or leading /)");
  }

  let args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args)) {
      throw new Error('Manifest field "args" must be an array of strings.');
    }
    if (raw.args.length > 64) {
      throw new Error('Manifest field "args" may contain at most 64 entries.');
    }
    args = raw.args.map((entry, idx) => assertNoControlChars(entry, `args[${idx}]`, 512));
  }

  const port = assertIntegerInRange(raw.port, "port", 1024, 65535);
  if (RESERVED_APP_PORTS.has(port)) {
    throw new Error("port conflicts with a reserved Cloudtop host port (22, 80, 443, 3389, 3773, 9120)");
  }

  const healthcheckPath =
    raw.healthcheckPath === undefined ? "/" : assertString(raw.healthcheckPath, "healthcheckPath");
  if (!HTTP_PATH_REGEX.test(healthcheckPath)) {
    throw new Error("healthcheckPath must start with / and contain only URL-safe characters");
  }

  const healthcheckTimeoutSeconds =
    raw.healthcheckTimeoutSeconds === undefined
      ? 45
      : assertIntegerInRange(raw.healthcheckTimeoutSeconds, "healthcheckTimeoutSeconds", 5, 180);

  let vaultSecret: string | undefined;
  if (raw.vaultSecret !== undefined) {
    const secretName = assertString(raw.vaultSecret, "vaultSecret");
    if (!VAULT_SECRET_REGEX.test(secretName)) {
      throw new Error("vaultSecret must follow app-<name>-env naming");
    }
    const expected = `app-${base.name}-env`;
    if (secretName !== expected) {
      throw new Error(
        `vaultSecret must be "${expected}" for app "${base.name}" (cross-app secret access is forbidden)`,
      );
    }
    vaultSecret = secretName;
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      throw new Error('Manifest field "env" must be an object mapping keys to strings.');
    }
    for (const [k, v] of Object.entries(raw.env)) {
      if (!ENV_KEY_REGEX.test(k)) {
        throw new Error(`env keys must match ^[A-Z_][A-Z0-9_]*$ (got "${k}")`);
      }
      env[k] = assertNoControlChars(v, `env.${k}`, 2048);
    }
  }

  const memoryMax =
    raw.memoryMax === undefined ? "512M" : assertString(raw.memoryMax, "memoryMax");
  if (!MEMORY_MAX_REGEX.test(memoryMax)) {
    throw new Error("memoryMax must look like 256M, 512M, or 2G");
  }

  const setCfConnectingIp =
    raw.setCfConnectingIp === undefined
      ? false
      : assertBoolean(raw.setCfConnectingIp, "setCfConnectingIp");

  let blockExternalPaths: string[] = [];
  if (raw.blockExternalPaths !== undefined) {
    if (!Array.isArray(raw.blockExternalPaths)) {
      throw new Error('Manifest field "blockExternalPaths" must be an array of paths.');
    }
    if (raw.blockExternalPaths.length > 20) {
      throw new Error('Manifest field "blockExternalPaths" may contain at most 20 entries.');
    }
    blockExternalPaths = raw.blockExternalPaths.map((entry, idx) => {
      const p = assertString(entry, `blockExternalPaths[${idx}]`);
      if (!HTTP_PATH_REGEX.test(p)) {
        throw new Error("blockExternalPaths entries must start with /");
      }
      return p;
    });
  }

  const cron = parseCronJobs(raw.cron);

  return {
    ...base,
    type: "service",
    exec,
    args,
    port,
    healthcheckPath,
    healthcheckTimeoutSeconds,
    ...(vaultSecret !== undefined ? { vaultSecret } : {}),
    env,
    memoryMax,
    setCfConnectingIp,
    blockExternalPaths,
    cron,
  };
}

/**
 * Resolves a manifest that optionally declares an `environments` map (e.g. `preview` / `production`),
 * merging base fields with the selected environment's overrides before running strict validation.
 */
export function resolveAppManifestForEnvironment(
  raw: unknown,
  environmentName?: string,
): AppManifest {
  if (!isPlainObject(raw)) {
    return validateAppManifest(raw);
  }
  const { environments, ...baseFields } = raw;

  if (!environmentName) {
    return validateAppManifest(baseFields);
  }

  if (!ENV_NAME_REGEX.test(environmentName)) {
    throw new Error(`Invalid environment name "${environmentName}". Must match ${ENV_NAME_REGEX.source}.`);
  }

  if (environments === undefined) {
    return validateAppManifest(baseFields);
  }
  if (!isPlainObject(environments)) {
    throw new Error('Manifest "environments" must be an object mapping environment names to overrides.');
  }

  if (!(environmentName in environments)) {
    throw new Error(
      `Environment "${environmentName}" is not defined in manifest "environments" (available: ${Object.keys(environments).join(", ") || "none"}).`,
    );
  }

  const override = environments[environmentName];
  if (!isPlainObject(override)) {
    throw new Error(`Manifest override for environment "${environmentName}" must be an object.`);
  }

  const mergedEnv =
    isPlainObject(baseFields.env) && isPlainObject(override.env)
      ? { ...baseFields.env, ...override.env }
      : override.env !== undefined
        ? override.env
        : baseFields.env;

  const merged: Record<string, unknown> = {
    ...baseFields,
    ...override,
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
  };

  return validateAppManifest(merged);
}

export function validateAppName(name: string): string {
  if (!APP_NAME_REGEX.test(name)) {
    throw new Error(`Invalid app name "${name}". Must match ${APP_NAME_REGEX.source}.`);
  }
  return name;
}

export function validateStorePath(storePath: string): string {
  if (!NIX_STORE_PATH_REGEX.test(storePath) || storePath.includes("..")) {
    throw new Error(`Invalid Nix store path "${storePath}".`);
  }
  return storePath;
}

export type ParsedSshGateCommand =
  | { kind: "nix-store-serve" }
  | { kind: "app-deploy"; args: string[] };

const FORBIDDEN_SHELL_CHARS = /[;&|`$()<>\\'"\r\n\0\t]/;

function assertAllowedAppScope(appName: string, allowedApps?: ReadonlySet<string>): void {
  if (allowedApps && allowedApps.size > 0 && !allowedApps.has(appName)) {
    throw new Error(`SSH deploy key is not authorized for app "${appName}".`);
  }
}

export function parseAllowedAppsEnv(raw: string | undefined): ReadonlySet<string> | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  const set = new Set<string>();
  for (const part of trimmed.split(",")) {
    const name = part.trim();
    if (!name) continue;
    set.add(validateAppName(name));
  }
  return set.size > 0 ? set : undefined;
}

/**
 * Strictly validates SSH_ORIGINAL_COMMAND for the restricted `appdeploy` SSH account.
 * Allows ONLY `nix-store --serve --write` (for `nix copy`) and the exact `cloudtop-app-deploy`
 * subcommands needed by CI. When `allowedApps` is provided (e.g. via authorized_keys
 * `environment="CLOUDTOP_ALLOWED_APPS=..."`), restricts app-targeting commands to that allowlist.
 */
export function validateSshGateCommand(
  originalCommand: string | undefined,
  allowedApps?: ReadonlySet<string>,
): ParsedSshGateCommand {
  const trimmed = (originalCommand ?? "").trim();
  if (!trimmed) {
    throw new Error("Interactive shell access is disabled for appdeploy.");
  }
  if (FORBIDDEN_SHELL_CHARS.test(trimmed)) {
    throw new Error("Rejected SSH command containing forbidden shell metacharacters.");
  }

  const tokens = trimmed.split(" ").filter((t) => t.length > 0);
  if (
    tokens.length === 3 &&
    tokens[0] === "nix-store" &&
    tokens[1] === "--serve" &&
    tokens[2] === "--write"
  ) {
    return { kind: "nix-store-serve" };
  }

  if (tokens[0] !== "cloudtop-app-deploy") {
    throw new Error(
      `Unauthorized command "${tokens[0]}". Only nix-store --serve --write and cloudtop-app-deploy are allowed.`,
    );
  }

  const isScoped = allowedApps !== undefined && allowedApps.size > 0;
  const sub = tokens[1];

  if (sub === "deploy") {
    // cloudtop-app-deploy deploy <name> <storePath> --manifest-stdin [--refresh-secrets]
    if (tokens.length < 5 || tokens.length > 6) {
      throw new Error(
        "Usage: cloudtop-app-deploy deploy <name> <storePath> --manifest-stdin [--refresh-secrets]",
      );
    }
    const name = validateAppName(tokens[2]!);
    assertAllowedAppScope(name, allowedApps);
    const storePath = validateStorePath(tokens[3]!);
    if (tokens[4] !== "--manifest-stdin") {
      throw new Error("Remote deploy must pass --manifest-stdin.");
    }
    const extra = tokens[5];
    if (extra !== undefined && extra !== "--refresh-secrets") {
      throw new Error(`Unsupported deploy flag "${extra}".`);
    }
    return {
      kind: "app-deploy",
      args: extra
        ? ["deploy", name, storePath, "--manifest-stdin", extra]
        : ["deploy", name, storePath, "--manifest-stdin"],
    };
  }

  if (sub === "rollback" || sub === "remove") {
    if (tokens.length !== 3) {
      throw new Error(`Usage: cloudtop-app-deploy ${sub} <name>`);
    }
    const name = validateAppName(tokens[2]!);
    assertAllowedAppScope(name, allowedApps);
    return { kind: "app-deploy", args: [sub, name] };
  }

  if (sub === "status") {
    if (tokens.length === 2) {
      if (isScoped) {
        throw new Error("Scoped SSH deploy keys must specify an app name for status.");
      }
      return { kind: "app-deploy", args: ["status"] };
    }
    if (tokens.length === 3) {
      const name = validateAppName(tokens[2]!);
      assertAllowedAppScope(name, allowedApps);
      return { kind: "app-deploy", args: ["status", name] };
    }
    throw new Error("Usage: cloudtop-app-deploy status [name]");
  }

  if (sub === "list" && tokens.length === 2) {
    if (isScoped) {
      throw new Error("Scoped SSH deploy keys cannot list all apps.");
    }
    return { kind: "app-deploy", args: ["list"] };
  }

  if (sub === "has-path") {
    if (tokens.length !== 3) {
      throw new Error("Usage: cloudtop-app-deploy has-path <storePath>");
    }
    return { kind: "app-deploy", args: ["has-path", validateStorePath(tokens[2]!)] };
  }

  if (sub === "current-path") {
    if (tokens.length !== 3) {
      throw new Error("Usage: cloudtop-app-deploy current-path <name>");
    }
    const name = validateAppName(tokens[2]!);
    assertAllowedAppScope(name, allowedApps);
    return { kind: "app-deploy", args: ["current-path", name] };
  }

  throw new Error(`Unauthorized cloudtop-app-deploy subcommand "${sub ?? ""}".`);
}

export function checkAppCollisions(
  candidate: AppManifest,
  existingManifests: readonly AppManifest[],
): void {
  for (const existing of existingManifests) {
    if (existing.name === candidate.name) continue;

    if (candidate.type === "service" && existing.type === "service" && candidate.port === existing.port) {
      throw new Error(
        `Port collision: port ${candidate.port} requested by "${candidate.name}" is already in use by "${existing.name}".`,
      );
    }

    if (
      candidate.publicPort !== undefined &&
      existing.publicPort !== undefined &&
      candidate.publicPort === existing.publicPort
    ) {
      throw new Error(
        `Public port collision: publicPort ${candidate.publicPort} requested by "${candidate.name}" is already routed to "${existing.name}".`,
      );
    }

    const existingDomains = new Set(existing.domains);
    for (const domain of candidate.domains) {
      if (existingDomains.has(domain)) {
        throw new Error(
          `Domain collision: domain "${domain}" requested by "${candidate.name}" is already routed to "${existing.name}".`,
        );
      }
    }
  }
}

export function formatSystemdEnv(key: string, value: string): string {
  if (!ENV_KEY_REGEX.test(key)) {
    throw new Error(`Invalid environment variable key "${key}".`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Environment variable "${key}" must not contain newlines or NUL bytes.`);
  }
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `Environment="${key}=${escaped}"`;
}

export function formatSystemdExecArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error("ExecStart arguments must not contain newlines or NUL bytes.");
  }
  if (/^[A-Za-z0-9._/:=@+-]+$/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

export interface RuntimePaths {
  appsRoot: string;
  ferronSitesDir: string;
  gcrootsDir: string;
  systemdRunDir: string;
  secretsAppsDir: string;
  acmeCacheDir: string;
  appUser: string;
  appGroup: string;
}

export const DEFAULT_RUNTIME_PATHS: RuntimePaths = {
  appsRoot: "/data/apps",
  ferronSitesDir: "/data/apps/.ferron/sites",
  gcrootsDir: "/nix/var/nix/gcroots/cloudtop-apps",
  systemdRunDir: "/run/systemd/system",
  secretsAppsDir: "/run/cloudtop-secrets/apps",
  acmeCacheDir: "/data/ferron/acme",
  appUser: "cloudtop-apps",
  appGroup: "cloudtop-apps",
};

export function renderSystemdServiceUnit(
  manifest: ServiceAppManifest,
  storePath: string,
  paths: RuntimePaths = DEFAULT_RUNTIME_PATHS,
): string {
  validateStorePath(storePath);
  const stateDir = path.posix.join(paths.appsRoot, manifest.name, "state");
  const execBinary = path.posix.join(storePath, manifest.exec);
  const execParts = [execBinary, ...manifest.args].map(formatSystemdExecArg);

  const envLines: string[] = [
    formatSystemdEnv("PORT", String(manifest.port)),
    formatSystemdEnv("HOST", "127.0.0.1"),
    formatSystemdEnv("HOME", stateDir),
    formatSystemdEnv("CLOUDTOP_APP_NAME", manifest.name),
    formatSystemdEnv("CLOUDTOP_APP_STATE_DIR", stateDir),
    formatSystemdEnv("PATH", "/run/current-system/sw/bin"),
  ];

  for (const [k, v] of Object.entries(manifest.env).sort(([a], [b]) => a.localeCompare(b))) {
    envLines.push(formatSystemdEnv(k, v));
  }

  const secretEnvFile = path.posix.join(paths.secretsAppsDir, `${manifest.name}.env`);

  const lines = [
    `# Managed dynamically by cloudtop-app-deploy in ${paths.systemdRunDir} (zero-downtime across nixos-rebuild switch)`,
    "[Unit]",
    `Description=Cloudtop App (${manifest.name})`,
    "After=network-online.target data.mount cloudtop-vault-sync.service",
    "Wants=network-online.target",
    "RequiresMountsFor=/data",
    "",
    "[Service]",
    "Type=simple",
    `User=${paths.appUser}`,
    `Group=${paths.appGroup}`,
    `WorkingDirectory=${stateDir}`,
    ...envLines,
    `EnvironmentFile=-${secretEnvFile}`,
    `ExecStart=${execParts.join(" ")}`,
    "Restart=always",
    "RestartSec=5s",
    "TimeoutStopSec=20s",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "PrivatePIDs=yes",
    "PrivateIPC=yes",
    "ProtectProc=invisible",
    "ProcSubset=pid",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ProtectClock=yes",
    "ProtectKernelLogs=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectControlGroups=yes",
    "RestrictSUIDSGID=yes",
    "RestrictRealtime=yes",
    "LockPersonality=yes",
    "RestrictNamespaces=yes",
    "CapabilityBoundingSet=",
    "SystemCallArchitectures=native",
    `TemporaryFileSystem=${paths.appsRoot}:size=1M`,
    `BindPaths=${stateDir}`,
    "InaccessiblePaths=/data/ferron /data/komodo",
    `MemoryMax=${manifest.memoryMax}`,
    "",
  ];
  return lines.join("\n");
}

export function renderCronUnits(
  manifest: ServiceAppManifest,
  job: AppCronJob,
): { serviceName: string; timerName: string; serviceUnit: string; timerUnit: string } {
  const baseName = `cloudtop-app-${manifest.name}-cron-${job.name}`;
  const targetUrl = `http://127.0.0.1:${manifest.port}${job.path}`;
  const serviceUnit = [
    `# Managed dynamically by cloudtop-app-deploy for ${manifest.name} cron job "${job.name}"`,
    "[Unit]",
    `Description=Cloudtop App (${manifest.name}) scheduled job: ${job.name}`,
    `After=cloudtop-app-${manifest.name}.service`,
    `Requires=cloudtop-app-${manifest.name}.service`,
    "",
    "[Service]",
    "Type=oneshot",
    "DynamicUser=yes",
    `ExecStart=/run/current-system/sw/bin/curl -fsS --max-time 120 -X ${job.method} ${formatSystemdExecArg(targetUrl)}`,
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectControlGroups=yes",
    "LockPersonality=yes",
    "RestrictNamespaces=yes",
    "CapabilityBoundingSet=",
    "SystemCallArchitectures=native",
    "IPAddressDeny=any",
    "IPAddressAllow=127.0.0.1/32",
    "IPAddressAllow=::1/128",
    "",
  ].join("\n");

  const timerUnit = [
    `# Managed dynamically by cloudtop-app-deploy for ${manifest.name} cron job "${job.name}"`,
    "[Unit]",
    `Description=Timer for Cloudtop App (${manifest.name}) scheduled job: ${job.name}`,
    "",
    "[Timer]",
    `OnCalendar=${job.onCalendar}`,
    "Persistent=true",
    `Unit=${baseName}.service`,
    "",
  ].join("\n");

  return {
    serviceName: `${baseName}.service`,
    timerName: `${baseName}.timer`,
    serviceUnit,
    timerUnit,
  };
}

/**
 * Generates a Ferron 2.8.1 KDL site snippet for a deployed public app.
 * Verified against ferronweb/ferron@2.8.1 KDL adapter, TLS/ACME setup, and rproxy module.
 */
export function renderFerronSiteKdl(
  manifest: AppManifest,
  currentPath: string,
  paths: RuntimePaths = DEFAULT_RUNTIME_PATHS,
): string {
  const isPortOnly = manifest.publicPort !== undefined;
  const hostSpec = isPortOnly ? `:${manifest.publicPort}` : manifest.domains.join(",");
  const enableTls = !isPortOnly && manifest.tls !== false;
  const lines: string[] = [
    `// Managed by cloudtop-app-deploy for app "${manifest.name}"`,
    `"${hostSpec}" {`,
  ];

  if (enableTls) {
    lines.push("  auto_tls #true");
    lines.push(`  auto_tls_cache "${paths.acmeCacheDir}"`);
    lines.push('  auto_tls_challenge "http-01"');
    lines.push("  auto_tls_letsencrypt_production #true");
    if (manifest.acmeEmail) {
      lines.push(`  auto_tls_contact "${manifest.acmeEmail}"`);
    }
  } else {
    lines.push("  auto_tls #false");
  }

  if (manifest.type === "service") {
    // Block external public internet access to internal loopback-only endpoints (cron + explicit blockExternalPaths)
    const blockedPaths = new Set<string>();
    for (const p of manifest.blockExternalPaths) {
      blockedPaths.add(p.split("?")[0]!);
    }
    for (const job of manifest.cron) {
      const pathname = job.path.split("?")[0]!;
      blockedPaths.add(pathname);
      if (pathname === "/cdn-cgi/handler/scheduled" || pathname === "/__scheduled") {
        blockedPaths.add("/cdn-cgi/handler/scheduled");
        blockedPaths.add("/__scheduled");
      }
    }
    for (const pathname of [...blockedPaths].sort()) {
      const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&");
      lines.push(`  status 404 regex="^${escaped}([/?]|$)"`);
    }

    lines.push(`  proxy "http://127.0.0.1:${manifest.port}"`);
    if (manifest.setCfConnectingIp) {
      // Overwrites any client-sent header with the real peer IP so rate-limiters cannot be spoofed
      lines.push('  proxy_request_header_replace "cf-connecting-ip" "{client_ip_canonical}"');
    }
  } else {
    const rootDir =
      manifest.root === "." ? currentPath : path.posix.join(currentPath, manifest.root);
    lines.push(`  root "${rootDir}"`);
  }

  lines.push("}", "");
  return lines.join("\n");
}

// =============================================================================
// Runtime reconciler (executes on the Cloudtop NixOS VM)
// =============================================================================

function runCmd(cmd: string[], opts: { allowFailure?: boolean } = {}): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  const stdout = res.stdout.toString("utf8");
  const stderr = res.stderr.toString("utf8");
  if (res.exitCode !== 0 && !opts.allowFailure) {
    throw new Error(`Command failed (${cmd.join(" ")}): ${stderr.trim() || stdout.trim()}`);
  }
  return { exitCode: res.exitCode, stdout, stderr };
}

function writeFileAtomically(filePath: string, content: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

function readSymlinkTarget(linkPath: string): string | undefined {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return undefined;
  }
}

function updateSymlinkAtomically(linkPath: string, target: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmpLink = `${linkPath}.tmp.${process.pid}`;
  try {
    fs.unlinkSync(tmpLink);
  } catch {
    // ignore if absent
  }
  fs.symlinkSync(target, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

function isInsideRoot(rootDir: string, candidate: string): boolean {
  return candidate === rootDir || candidate.startsWith(`${rootDir}${path.sep}`);
}

export function resolveInsideStorePath(storePath: string, relPath: string): string {
  const resolvedStore = fs.realpathSync(storePath);
  const candidate = path.resolve(resolvedStore, relPath);
  const realCandidate = fs.realpathSync(candidate);
  if (!isInsideRoot(resolvedStore, realCandidate)) {
    throw new Error(`Path "${relPath}" escapes Nix store closure "${storePath}".`);
  }
  return realCandidate;
}

/**
 * Recursively verifies that no symlink inside a static app's web root escapes the closure
 * (prevents Ferron from serving host files such as /data/ferron/acme TLS private keys).
 */
export function assertNoEscapingSymlinks(storePath: string, rootDir: string): void {
  const resolvedStore = fs.realpathSync(storePath);
  const resolvedRoot = fs.realpathSync(rootDir);
  if (!isInsideRoot(resolvedStore, resolvedRoot)) {
    throw new Error(`Static root "${rootDir}" escapes Nix store closure "${storePath}".`);
  }

  const visitedDirs = new Set<string>([resolvedRoot]);
  const stack: string[] = [resolvedRoot];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = fs.realpathSync(fullPath);
        } catch {
          throw new Error(`Dangling or unreadable symlink "${fullPath}" inside static closure.`);
        }
        if (!isInsideRoot(resolvedStore, targetReal)) {
          throw new Error(
            `Symlink "${fullPath}" resolves outside Nix store closure "${storePath}" (-> "${targetReal}").`,
          );
        }
        const stat = fs.statSync(targetReal);
        if (stat.isDirectory() && !visitedDirs.has(targetReal)) {
          visitedDirs.add(targetReal);
          stack.push(targetReal);
        }
      } else if (entry.isDirectory()) {
        if (!visitedDirs.has(fullPath)) {
          visitedDirs.add(fullPath);
          stack.push(fullPath);
        }
      }
    }
  }
}

function loadExistingManifests(paths: RuntimePaths): AppManifest[] {
  if (!fs.existsSync(paths.appsRoot)) return [];
  const manifests: AppManifest[] = [];
  for (const entry of fs.readdirSync(paths.appsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifestPath = path.join(paths.appsRoot, entry.name, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = validateAppManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
      manifests.push(parsed);
    } catch (err) {
      console.warn(
        `Warning: ignoring invalid manifest at ${manifestPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return manifests;
}

function ensureAppStateDir(name: string, paths: RuntimePaths): string {
  const stateDir = path.join(paths.appsRoot, name, "state");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  runCmd(["chown", `${paths.appUser}:${paths.appGroup}`, stateDir]);
  fs.chmodSync(stateDir, 0o700);
  return stateDir;
}

function removeCronUnitsForApp(name: string, paths: RuntimePaths): void {
  if (!fs.existsSync(paths.systemdRunDir)) return;
  const prefix = `cloudtop-app-${name}-cron-`;
  const entries = fs.readdirSync(paths.systemdRunDir).filter((f) => f.startsWith(prefix));
  for (const file of entries) {
    if (file.endsWith(".timer") || file.endsWith(".service")) {
      runCmd(["systemctl", "stop", file], { allowFailure: true });
    }
    try {
      fs.unlinkSync(path.join(paths.systemdRunDir, file));
    } catch {
      // ignore
    }
  }
}

function syncCronUnits(manifest: ServiceAppManifest, paths: RuntimePaths): string[] {
  removeCronUnitsForApp(manifest.name, paths);
  const timerNames: string[] = [];
  for (const job of manifest.cron) {
    const rendered = renderCronUnits(manifest, job);
    writeFileAtomically(
      path.join(paths.systemdRunDir, rendered.serviceName),
      rendered.serviceUnit,
      0o644,
    );
    writeFileAtomically(
      path.join(paths.systemdRunDir, rendered.timerName),
      rendered.timerUnit,
      0o644,
    );
    timerNames.push(rendered.timerName);
  }
  return timerNames;
}

async function waitForHealthcheck(manifest: ServiceAppManifest): Promise<boolean> {
  const url = `http://127.0.0.1:${manifest.port}${manifest.healthcheckPath}`;
  const deadline = Date.now() + manifest.healthcheckTimeoutSeconds * 1000;
  const serviceName = `cloudtop-app-${manifest.name}.service`;

  while (Date.now() < deadline) {
    const active = runCmd(["systemctl", "is-active", serviceName], { allowFailure: true });
    if (active.stdout.trim() === "failed") {
      return false;
    }
    try {
      const res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(2000),
      });
      if (res.status >= 200 && res.status < 400) {
        return true;
      }
    } catch {
      // keep polling until deadline
    }
    await Bun.sleep(1000);
  }
  return false;
}

function reloadOrStopFerron(paths: RuntimePaths): void {
  const hasSites =
    fs.existsSync(paths.ferronSitesDir) &&
    fs.readdirSync(paths.ferronSitesDir).some((file) => file.endsWith(".kdl"));
  if (hasSites) {
    runCmd(["systemctl", "reload-or-restart", "cloudtop-ferron.service"]);
  } else {
    runCmd(["systemctl", "stop", "cloudtop-ferron.service"], { allowFailure: true });
  }
}

function applyRuntimeUnitsAndFerron(
  manifest: AppManifest,
  storePath: string,
  paths: RuntimePaths,
  opts: { skipRestartIfUnchanged?: boolean } = {},
): { restarted: boolean; timerNames: string[] } {
  const currentLink = path.join(paths.appsRoot, manifest.name, "current");
  let restarted = false;
  let timerNames: string[] = [];

  if (manifest.type === "service") {
    ensureAppStateDir(manifest.name, paths);
    const serviceName = `cloudtop-app-${manifest.name}.service`;
    const unitPath = path.join(paths.systemdRunDir, serviceName);
    const desiredUnit = renderSystemdServiceUnit(manifest, storePath, paths);

    const existingUnit = fs.existsSync(unitPath) ? fs.readFileSync(unitPath, "utf8") : undefined;
    const isActive =
      runCmd(["systemctl", "is-active", "--quiet", serviceName], { allowFailure: true }).exitCode ===
      0;

    if (opts.skipRestartIfUnchanged && existingUnit === desiredUnit && isActive) {
      // Idempotent boot/re-restore: leave live service untouched
      restarted = false;
    } else {
      writeFileAtomically(unitPath, desiredUnit, 0o644);
      timerNames = syncCronUnits(manifest, paths);
      runCmd(["systemctl", "daemon-reload"]);
      runCmd(["systemctl", "restart", serviceName]);
      for (const timer of timerNames) {
        runCmd(["systemctl", "start", timer]);
      }
      restarted = true;
    }
  } else {
    // Switching from service -> static cleans up any old service/cron units
    const serviceName = `cloudtop-app-${manifest.name}.service`;
    const unitPath = path.join(paths.systemdRunDir, serviceName);
    if (fs.existsSync(unitPath)) {
      runCmd(["systemctl", "stop", serviceName], { allowFailure: true });
      fs.unlinkSync(unitPath);
      removeCronUnitsForApp(manifest.name, paths);
      runCmd(["systemctl", "daemon-reload"]);
    }
  }

  const ferronSitePath = path.join(paths.ferronSitesDir, `${manifest.name}.kdl`);
  writeFileAtomically(ferronSitePath, renderFerronSiteKdl(manifest, currentLink, paths), 0o644);

  return { restarted, timerNames };
}

async function deployApp(
  name: string,
  storePath: string,
  manifest: AppManifest,
  paths: RuntimePaths,
  refreshSecrets: boolean,
): Promise<void> {
  validateAppName(name);
  validateStorePath(storePath);
  if (manifest.name !== name) {
    throw new Error(`Manifest name "${manifest.name}" does not match target app "${name}".`);
  }
  if (!fs.existsSync(storePath)) {
    throw new Error(`Store path "${storePath}" does not exist on this host. Run nix copy first.`);
  }

  if (manifest.type === "service") {
    const resolvedExec = resolveInsideStorePath(storePath, manifest.exec);
    fs.accessSync(resolvedExec, fs.constants.X_OK);
  } else {
    const resolvedRoot = resolveInsideStorePath(storePath, manifest.root);
    assertNoEscapingSymlinks(storePath, resolvedRoot);
  }

  const existingManifests = loadExistingManifests(paths);
  checkAppCollisions(manifest, existingManifests);

  if (manifest.type === "service" && manifest.vaultSecret) {
    const secretFile = path.join(paths.secretsAppsDir, `${manifest.name}.env`);
    if (refreshSecrets || !fs.existsSync(secretFile)) {
      console.log(`Refreshing OCI Vault secrets before starting "${manifest.name}"...`);
      runCmd(["systemctl", "start", "cloudtop-vault-sync.service"], { allowFailure: true });
    }
    if (!fs.existsSync(secretFile)) {
      console.warn(
        `Warning: expected OCI Vault secret "${manifest.vaultSecret}" (${secretFile}) was not found yet.`,
      );
    }
  }

  const appDir = path.join(paths.appsRoot, name);
  const currentLink = path.join(appDir, "current");
  const previousLink = path.join(appDir, "previous");
  const manifestFile = path.join(appDir, "manifest.json");
  const prevManifestFile = path.join(appDir, "previous-manifest.json");
  const gcCurrent = path.join(paths.gcrootsDir, `${name}-current`);
  const gcPrevious = path.join(paths.gcrootsDir, `${name}-previous`);

  let hadPrevious = false;
  const previousStorePath = readSymlinkTarget(currentLink);
  let previousManifest: AppManifest | undefined;

  if (previousStorePath && fs.existsSync(manifestFile)) {
    previousManifest = validateAppManifest(JSON.parse(fs.readFileSync(manifestFile, "utf8")));
    hadPrevious = true;
  }

  fs.mkdirSync(appDir, { recursive: true, mode: 0o755 });
  if (hadPrevious && previousStorePath && previousManifest) {
    updateSymlinkAtomically(previousLink, previousStorePath);
    updateSymlinkAtomically(gcPrevious, previousStorePath);
    writeFileAtomically(prevManifestFile, `${JSON.stringify(previousManifest, null, 2)}\n`, 0o644);
  }

  updateSymlinkAtomically(currentLink, storePath);
  updateSymlinkAtomically(gcCurrent, storePath);
  writeFileAtomically(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 0o644);

  applyRuntimeUnitsAndFerron(manifest, storePath, paths);

  if (manifest.type === "service") {
    console.log(
      `Waiting for healthcheck http://127.0.0.1:${manifest.port}${manifest.healthcheckPath} (timeout ${manifest.healthcheckTimeoutSeconds}s)...`,
    );
    const healthy = await waitForHealthcheck(manifest);
    if (!healthy) {
      const logs = runCmd(
        ["journalctl", "-u", `cloudtop-app-${name}.service`, "-n", "40", "--no-pager"],
        { allowFailure: true },
      );
      console.error(`Healthcheck FAILED for "${name}". Recent service logs:\n${logs.stdout}`);

      if (hadPrevious && previousStorePath && previousManifest) {
        console.error(`Rolling back "${name}" to previous closure ${previousStorePath}...`);
        updateSymlinkAtomically(currentLink, previousStorePath);
        updateSymlinkAtomically(gcCurrent, previousStorePath);
        writeFileAtomically(manifestFile, `${JSON.stringify(previousManifest, null, 2)}\n`, 0o644);
        applyRuntimeUnitsAndFerron(previousManifest, previousStorePath, paths);
        reloadOrStopFerron(paths);
      } else {
        runCmd(["systemctl", "stop", `cloudtop-app-${name}.service`], { allowFailure: true });
      }
      throw new Error(`Deployment of "${name}" failed healthcheck and was aborted.`);
    }
  }

  reloadOrStopFerron(paths);
  const routeLabel =
    manifest.publicPort !== undefined
      ? `http://<cloudtop-ip>:${manifest.publicPort}`
      : manifest.domains.join(", ");
  console.log(`[OK] Deployed "${name}" -> ${storePath} (route: ${routeLabel})`);
}

async function rollbackApp(name: string, paths: RuntimePaths): Promise<void> {
  validateAppName(name);
  const appDir = path.join(paths.appsRoot, name);
  const previousLink = path.join(appDir, "previous");
  const prevManifestFile = path.join(appDir, "previous-manifest.json");
  if (!fs.existsSync(previousLink) || !fs.existsSync(prevManifestFile)) {
    throw new Error(`No previous release found for "${name}".`);
  }
  const targetStorePath = fs.readlinkSync(previousLink);
  const targetManifest = validateAppManifest(JSON.parse(fs.readFileSync(prevManifestFile, "utf8")));
  await deployApp(name, targetStorePath, targetManifest, paths, false);
}

function removeApp(name: string, paths: RuntimePaths, purgeState: boolean): void {
  validateAppName(name);
  const serviceName = `cloudtop-app-${name}.service`;
  runCmd(["systemctl", "stop", serviceName], { allowFailure: true });
  const unitPath = path.join(paths.systemdRunDir, serviceName);
  if (fs.existsSync(unitPath)) {
    fs.unlinkSync(unitPath);
  }
  removeCronUnitsForApp(name, paths);
  runCmd(["systemctl", "daemon-reload"], { allowFailure: true });

  const ferronSitePath = path.join(paths.ferronSitesDir, `${name}.kdl`);
  if (fs.existsSync(ferronSitePath)) {
    fs.unlinkSync(ferronSitePath);
  }
  reloadOrStopFerron(paths);

  for (const suffix of ["current", "previous"]) {
    const gcPath = path.join(paths.gcrootsDir, `${name}-${suffix}`);
    if (fs.existsSync(gcPath)) {
      fs.unlinkSync(gcPath);
    }
  }

  const appDir = path.join(paths.appsRoot, name);
  for (const file of ["current", "previous", "manifest.json", "previous-manifest.json"]) {
    const p = path.join(appDir, file);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  }
  if (purgeState && fs.existsSync(appDir)) {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
  console.log(
    `[OK] Removed app "${name}"${purgeState ? " (state purged)" : " (state preserved at " + path.join(appDir, "state") + ")"}.`,
  );
}

function restoreApps(paths: RuntimePaths): void {
  const manifests = loadExistingManifests(paths);
  if (manifests.length === 0) {
    console.log("No deployed Cloudtop apps found to restore.");
    return;
  }

  for (const manifest of manifests) {
    const currentLink = path.join(paths.appsRoot, manifest.name, "current");
    if (!fs.existsSync(currentLink)) {
      console.warn(`Skipping "${manifest.name}": missing current symlink.`);
      continue;
    }
    const storePath = fs.readlinkSync(currentLink);
    if (!fs.existsSync(storePath)) {
      console.error(`Skipping "${manifest.name}": store path "${storePath}" missing.`);
      continue;
    }
    try {
      const res = applyRuntimeUnitsAndFerron(manifest, storePath, paths, {
        skipRestartIfUnchanged: true,
      });
      console.log(
        `[OK] Restored "${manifest.name}" (${res.restarted ? "started" : "already running"}).`,
      );
    } catch (err) {
      console.error(
        `Failed to restore "${manifest.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  reloadOrStopFerron(paths);
}

function printStatus(paths: RuntimePaths, filterName?: string): void {
  if (filterName) validateAppName(filterName);
  const manifests = loadExistingManifests(paths).filter(
    (m) => !filterName || m.name === filterName,
  );
  if (manifests.length === 0) {
    console.log(filterName ? `App "${filterName}" is not deployed.` : "No apps deployed.");
    return;
  }
  for (const m of manifests) {
    const currentLink = path.join(paths.appsRoot, m.name, "current");
    const storePath = fs.existsSync(currentLink) ? fs.readlinkSync(currentLink) : "(missing)";
    const state =
      m.type === "service"
        ? runCmd(["systemctl", "is-active", `cloudtop-app-${m.name}.service`], {
            allowFailure: true,
          }).stdout.trim() || "inactive"
        : "static";
    const endpoint = m.type === "service" ? `127.0.0.1:${m.port}` : `static:${m.root}`;
    const route = m.publicPort !== undefined ? `:${m.publicPort}` : m.domains.join(",");
    console.log(`${m.name}\t${state}\t${endpoint}\t${route}\t${storePath}`);
  }
}

async function runSshGate(): Promise<void> {
  const allowedApps = parseAllowedAppsEnv(process.env.CLOUDTOP_ALLOWED_APPS);
  const parsed = validateSshGateCommand(process.env.SSH_ORIGINAL_COMMAND, allowedApps);
  const cmd =
    parsed.kind === "nix-store-serve"
      ? ["/run/current-system/sw/bin/nix-store", "--serve", "--write"]
      : ["/run/wrappers/bin/sudo", "-n", "/run/current-system/sw/bin/cloudtop-app-deploy", ...parsed.args];

  const proc = Bun.spawn(cmd, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  process.exit(code);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "--ssh-gate") {
    await runSshGate();
    return;
  }

  const sub = argv[0];
  const paths = DEFAULT_RUNTIME_PATHS;

  if (sub === "deploy") {
    const name = argv[1];
    const storePath = argv[2];
    if (!name || !storePath) {
      throw new Error(
        "Usage: cloudtop-app-deploy deploy <name> <storePath> (--manifest-stdin | --manifest <file>) [--refresh-secrets]",
      );
    }
    let manifestJson: string | undefined;
    let refreshSecrets = false;
    let envName: string | undefined;
    for (let i = 3; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === "--manifest-stdin") {
        manifestJson = await new Response(Bun.stdin.stream()).text();
      } else if (arg === "--manifest" && argv[i + 1]) {
        manifestJson = fs.readFileSync(argv[++i]!, "utf8");
      } else if (arg === "--env" && argv[i + 1]) {
        envName = argv[++i];
      } else if (arg === "--refresh-secrets") {
        refreshSecrets = true;
      } else {
        throw new Error(`Unknown deploy option "${arg}".`);
      }
    }
    if (!manifestJson) {
      throw new Error("Missing manifest input. Provide --manifest-stdin or --manifest <file>.");
    }
    const manifest = resolveAppManifestForEnvironment(JSON.parse(manifestJson), envName);
    await deployApp(name, storePath, manifest, paths, refreshSecrets);
    return;
  }

  if (sub === "rollback") {
    if (!argv[1]) throw new Error("Usage: cloudtop-app-deploy rollback <name>");
    await rollbackApp(argv[1], paths);
    return;
  }

  if (sub === "remove") {
    if (!argv[1]) throw new Error("Usage: cloudtop-app-deploy remove <name> [--purge-state]");
    const purgeState = argv.includes("--purge-state");
    removeApp(argv[1], paths, purgeState);
    return;
  }

  if (sub === "restore") {
    restoreApps(paths);
    return;
  }

  if (sub === "status" || sub === "list") {
    printStatus(paths, sub === "status" ? argv[1] : undefined);
    return;
  }

  if (sub === "has-path") {
    if (!argv[1]) throw new Error("Usage: cloudtop-app-deploy has-path <storePath>");
    const target = validateStorePath(argv[1]);
    process.exit(fs.existsSync(target) ? 0 : 1);
  }

  if (sub === "current-path") {
    if (!argv[1]) throw new Error("Usage: cloudtop-app-deploy current-path <name>");
    const name = validateAppName(argv[1]);
    const currentLink = path.join(paths.appsRoot, name, "current");
    const target = readSymlinkTarget(currentLink);
    if (!target || !fs.existsSync(target)) {
      console.error(`No active closure found for app "${name}".`);
      process.exit(1);
    }
    validateStorePath(target);
    console.log(target);
    return;
  }

  throw new Error(
    "Usage: cloudtop-app-deploy <deploy|rollback|remove|restore|status|list|has-path|current-path> [args...]",
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("cloudtop-app-deploy error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
