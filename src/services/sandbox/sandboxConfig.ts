import { createHash, createHmac } from 'node:crypto';
import { JWT_SECRET } from '../../config/jwt.js';
import type { SandboxProfile, ServerConfig, ServerRuntimeMode } from '../../types/index.js';
import { usesStdioTransport } from '../../utils/serverConfigValidation.js';
import { hasCredentialTemplate } from '../../utils/credentialTemplate.js';
import { hasStagedTools } from '../fileStaging/adapter.js';

export const SANDBOX_CONTAINER_PORT = 8000;

// Default registry/index mirrors for packages installed at runtime inside a
// sandbox. Server-specific env overrides these.
export const SANDBOX_DEFAULT_ENV: Record<string, string> = {
  npm_config_registry: 'https://registry.npmmirror.com',
  UV_DEFAULT_INDEX: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  PIP_INDEX_URL: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  PLAYWRIGHT_DOWNLOAD_HOST: 'https://npmmirror.com/mirrors/playwright',
  // The sandbox container itself already drops all capabilities and enables
  // no-new-privileges; Chromium's user-namespace sandbox cannot start there.
  PLAYWRIGHT_MCP_SANDBOX: 'false',
};

export const SANDBOX_LABEL_MANAGED = 'mcphub.sandbox';
export const SANDBOX_LABEL_SERVER = 'mcphub.server';
export const SANDBOX_LABEL_KIND = 'mcphub.kind';
export const SANDBOX_LABEL_CONFIG_HASH = 'mcphub.config-hash';
export const SANDBOX_LABEL_PROFILE = 'mcphub.profile';

export const GENERAL_NETWORK_NAME = 'mcphub-sb-general';

export interface SandboxSettings {
  enabled: boolean;
  dockerHost: string;
  image: string;
  host: string;
  defaultMemoryMb: number;
  defaultCpus: number;
  pidsLimit: number;
  defaultEnabled: boolean;
  startTimeoutMs: number;
  maxMemoryMb: number;
}

const readBoolean = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw);
};

const readPositiveInt = (name: string, fallback: number, min = 1, max = 65536): number => {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    return fallback;
  }
  return value;
};

const readPositiveFloat = (name: string, fallback: number, min = 0.1, max = 64): number => {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
};

export const resolveSandboxSettings = (): SandboxSettings => {
  const host = (process.env.MCP_SANDBOX_HOST?.trim() || 'mcphub-dind')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  return {
    enabled: readBoolean('MCP_SANDBOX_ENABLED', false),
    dockerHost:
      process.env.MCP_SANDBOX_DOCKER_HOST?.trim() || 'unix:///var/run/mcphub-dind/docker.sock',
    image:
      process.env.MCP_SANDBOX_IMAGE?.trim() || 'ghcr.io/ljq29/onemcphub-sandbox:latest',
    host,
    defaultMemoryMb: readPositiveInt('MCP_SANDBOX_DEFAULT_MEMORY_MB', 512, 32, 65536),
    defaultCpus: readPositiveFloat('MCP_SANDBOX_DEFAULT_CPUS', 1, 0.1, 64),
    pidsLimit: readPositiveInt('MCP_SANDBOX_PIDS_LIMIT', 256, 16, 65536),
    defaultEnabled: readBoolean('MCP_SANDBOX_DEFAULT', false),
    startTimeoutMs: readPositiveInt('MCP_SANDBOX_START_TIMEOUT_MS', 60_000, 1000, 600_000),
    maxMemoryMb: readPositiveInt('MCP_SANDBOX_MAX_MEMORY_MB', 0, 0, 1_048_576),
  };
};

export const isSandboxRuntimeEnabled = (settings = resolveSandboxSettings()): boolean =>
  settings.enabled;

export type SandboxDecision =
  | { enabled: true; profile: SandboxProfile }
  | {
      enabled: false;
      reason:
        | 'runtime-disabled'
        | 'config-disabled'
        | 'not-stdio'
        | 'credential-template'
        | 'staging'
        | 'owner-grant'
        | 'proxy'
        | 'per-session-client';
    };

export const resolveSandboxProfileOption = (config: ServerConfig): SandboxProfile => {
  const option = config.sandbox;
  if (typeof option === 'object' && option !== null && option.profile === 'general') {
    return 'general';
  }
  return 'sandbox';
};

export const resolveSandboxDecision = (
  config: ServerConfig,
  settings: SandboxSettings = resolveSandboxSettings(),
): SandboxDecision => {
  if (!settings.enabled) return { enabled: false, reason: 'runtime-disabled' };
  const option = config.sandbox;
  const profile = resolveSandboxProfileOption(config);
  let wanted: boolean;
  if (option === false) wanted = false;
  else if (option === true || (typeof option === 'object' && option !== null)) wanted = true;
  else wanted = settings.defaultEnabled;
  if (!wanted) return { enabled: false, reason: 'config-disabled' };
  if (!usesStdioTransport(config) || !config.command) return { enabled: false, reason: 'not-stdio' };
  if (hasCredentialTemplate(config)) return { enabled: false, reason: 'credential-template' };
  if (config.staging || hasStagedTools(config)) return { enabled: false, reason: 'staging' };
  if (config.requiresStdioOwnerGrant === true) return { enabled: false, reason: 'owner-grant' };
  if (config.proxy) return { enabled: false, reason: 'proxy' };
  if (profile === 'general' && config.perSessionClient === true) {
    return { enabled: false, reason: 'per-session-client' };
  }
  return { enabled: true, profile };
};

export const shouldRunInSandbox = (
  config: ServerConfig,
  settings: SandboxSettings = resolveSandboxSettings(),
): boolean => resolveSandboxDecision(config, settings).enabled;

export const resolveEffectiveRuntimeMode = (
  config: ServerConfig,
  settings: SandboxSettings = resolveSandboxSettings(),
): ServerRuntimeMode => {
  const decision = resolveSandboxDecision(config, settings);
  return decision.enabled ? decision.profile : 'local';
};

export const sandboxAuthToken = (serverName: string): string =>
  createHmac('sha256', JWT_SECRET).update(`mcphub:sandbox-token:${serverName}`).digest('hex');

export const sandboxSlug = (serverName: string): string => {
  const ascii =
    serverName
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'server';
  const hash = createHash('sha256').update(serverName).digest('hex').slice(0, 8);
  return `${ascii}-${hash}`;
};

export const sandboxHomeVolumeName = (serverName: string): string =>
  `mcphub-sandbox-home-${sandboxSlug(serverName)}`;

export interface SandboxContainerSpec {
  serverName: string;
  profile: SandboxProfile;
  image: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  authToken: string;
  containerName: string;
  networkName: string;
  volumeName: string;
  configHash: string;
  createConfig: Record<string, unknown>;
  networkLabels: Record<string, string>;
  volumeLabels: Record<string, string>;
}

export const buildSandboxSpec = (
  serverName: string,
  config: ServerConfig,
  settings: SandboxSettings,
  env: Record<string, string> = {},
): SandboxContainerSpec => {
  const override =
    typeof config.sandbox === 'object' && config.sandbox !== null ? config.sandbox : {};
  const profile: SandboxProfile = override.profile === 'general' ? 'general' : 'sandbox';
  const image = override.image?.trim() || settings.image;
  const memoryMb = override.memoryMb ?? settings.defaultMemoryMb;
  const cpus = override.cpus ?? settings.defaultCpus;
  const authToken = sandboxAuthToken(serverName);
  const command = (config.command ?? '').trim();
  const args = (config.args ?? []).map((arg) => String(arg));

  const envEntries: Record<string, string> = { ...SANDBOX_DEFAULT_ENV };
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && key.trim().length > 0) envEntries[key] = value;
  }

  const proxyArgs = [
    '--transport',
    'streamablehttp',
    '--host',
    '0.0.0.0',
    '--port',
    String(SANDBOX_CONTAINER_PORT),
    '--stateless',
    '--pass-environment',
    '--auth-bearer-token',
    authToken,
    '--allowed-host',
    `${settings.host}:*`,
    '--',
    command,
    ...args,
  ];

  const slug = sandboxSlug(serverName);
  const containerName = profile === 'general' ? `mcphub-general-${slug}` : `mcphub-sandbox-${slug}`;
  const networkName = profile === 'general' ? GENERAL_NETWORK_NAME : `mcphub-sb-${slug}`;
  const volumeName = sandboxHomeVolumeName(serverName);

  const hashInput = JSON.stringify({
    profile,
    image,
    memoryMb,
    cpus,
    pidsLimit: settings.pidsLimit,
    command,
    args,
    env: Object.fromEntries(Object.entries(envEntries).sort(([a], [b]) => a.localeCompare(b))),
    authToken,
  });
  const configHash = createHash('sha256').update(hashInput).digest('hex').slice(0, 16);

  const managedLabels = {
    [SANDBOX_LABEL_MANAGED]: '1',
    [SANDBOX_LABEL_SERVER]: serverName,
  };
  const volumeLabels = { ...managedLabels, [SANDBOX_LABEL_KIND]: 'home' };
  const networkLabels: Record<string, string> =
    profile === 'general'
      ? {
          [SANDBOX_LABEL_MANAGED]: '1',
          [SANDBOX_LABEL_KIND]: 'network',
          'mcphub.scope': 'general',
        }
      : { ...managedLabels, [SANDBOX_LABEL_KIND]: 'network' };
  const containerLabels = {
    ...managedLabels,
    [SANDBOX_LABEL_KIND]: 'container',
    [SANDBOX_LABEL_PROFILE]: profile,
    [SANDBOX_LABEL_CONFIG_HASH]: configHash,
  };

  const memoryBytes = memoryMb * 1024 * 1024;

  const createConfig = {
    Image: image,
    Cmd: proxyArgs,
    Env: Object.entries(envEntries).map(([key, value]) => `${key}=${value}`),
    WorkingDir: '/home/mcp',
    User: '1000:1000',
    ExposedPorts: { [`${SANDBOX_CONTAINER_PORT}/tcp`]: {} },
    Labels: containerLabels,
    HostConfig: {
      Memory: memoryBytes,
      MemorySwap: memoryBytes,
      NanoCpus: Math.round(cpus * 1e9),
      PidsLimit: settings.pidsLimit,
      ShmSize: 256 * 1024 * 1024,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: profile !== 'general',
      ...(profile !== 'general' ? { Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=256m' } } : {}),
      NetworkMode: networkName,
      PortBindings: { [`${SANDBOX_CONTAINER_PORT}/tcp`]: [{ HostPort: '' }] },
      Mounts: [{ Type: 'volume', Source: volumeName, Target: '/home/mcp' }],
      AutoRemove: false,
    },
  };

  return {
    serverName,
    profile,
    image,
    memoryMb,
    cpus,
    pidsLimit: settings.pidsLimit,
    authToken,
    containerName,
    networkName,
    volumeName,
    configHash,
    createConfig,
    networkLabels,
    volumeLabels,
  };
};
