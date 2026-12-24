import {
  GENERAL_NETWORK_NAME,
  SANDBOX_DEFAULT_ENV,
  buildSandboxSpec,
  resolveEffectiveRuntimeMode,
  resolveSandboxDecision,
  resolveSandboxSettings,
  sandboxAuthToken,
  sandboxSlug,
  shouldRunInSandbox,
  type SandboxSettings,
} from '../../src/services/sandbox/sandboxConfig.js';
import { parseDockerEndpoint } from '../../src/services/sandbox/dockerClient.js';
import type { ServerConfig } from '../../src/types/index.js';

const baseSettings: SandboxSettings = {
  enabled: true,
  dockerHost: 'unix:///var/run/mcphub-dind/docker.sock',
  image: 'ghcr.io/ljq29/onemcphub-sandbox:latest',
  host: 'mcphub-dind',
  defaultMemoryMb: 512,
  defaultCpus: 1,
  pidsLimit: 256,
  defaultEnabled: false,
  startTimeoutMs: 20000,
  maxMemoryMb: 0,
};

const baseConfig: ServerConfig = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-time'],
  env: { TZ: 'Asia/Shanghai' },
};

describe('sandbox config', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('resolves defaults and parses env overrides', () => {
    delete process.env.MCP_SANDBOX_ENABLED;
    delete process.env.MCP_SANDBOX_IMAGE;
    const defaults = resolveSandboxSettings();
    expect(defaults.enabled).toBe(false);
    expect(defaults.dockerHost).toBe('unix:///var/run/mcphub-dind/docker.sock');
    expect(defaults.host).toBe('mcphub-dind');
    expect(defaults.defaultMemoryMb).toBe(512);
    expect(defaults.defaultCpus).toBe(1);

    process.env.MCP_SANDBOX_ENABLED = 'true';
    process.env.MCP_SANDBOX_IMAGE = 'custom/sandbox:1';
    process.env.MCP_SANDBOX_HOST = 'http://127.0.0.1/';
    process.env.MCP_SANDBOX_DEFAULT_MEMORY_MB = '1024';
    process.env.MCP_SANDBOX_DEFAULT_CPUS = '1.5';
    process.env.MCP_SANDBOX_PIDS_LIMIT = '128';
    process.env.MCP_SANDBOX_DEFAULT = '1';
    const custom = resolveSandboxSettings();
    expect(custom).toMatchObject({
      enabled: true,
      image: 'custom/sandbox:1',
      host: '127.0.0.1',
      defaultMemoryMb: 1024,
      defaultCpus: 1.5,
      pidsLimit: 128,
      defaultEnabled: true,
    });
  });

  it('parses unix and tcp docker hosts', () => {
    expect(parseDockerEndpoint('unix:///run/dind/docker.sock')).toEqual({
      socketPath: '/run/dind/docker.sock',
    });
    expect(parseDockerEndpoint('tcp://mcphub-dind:2375')).toEqual({
      host: 'mcphub-dind',
      port: 2375,
      protocol: 'http:',
    });
    expect(parseDockerEndpoint('/var/run/docker.sock')).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });

  it('decides eligibility from env, per-server option and unsupported features', () => {
    expect(resolveSandboxDecision(baseConfig, { ...baseSettings, enabled: false })).toEqual({
      enabled: false,
      reason: 'runtime-disabled',
    });
    expect(resolveSandboxDecision(baseConfig, baseSettings)).toEqual({
      enabled: false,
      reason: 'config-disabled',
    });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: true }, baseSettings),
    ).toEqual({ enabled: true, profile: 'sandbox' });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: { memoryMb: 1024 } }, baseSettings),
    ).toEqual({ enabled: true, profile: 'sandbox' });
    expect(
      resolveSandboxDecision(baseConfig, { ...baseSettings, defaultEnabled: true }),
    ).toEqual({ enabled: true, profile: 'sandbox' });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: false }, { ...baseSettings, defaultEnabled: true }),
    ).toEqual({ enabled: false, reason: 'config-disabled' });

    expect(
      resolveSandboxDecision(
        { ...baseConfig, sandbox: true, credentialTemplate: [{ env: 'X', target: 'env' } as any] },
        baseSettings,
      ),
    ).toEqual({ enabled: false, reason: 'credential-template' });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: true, staging: { adapter: 'ssh' } }, baseSettings),
    ).toEqual({ enabled: false, reason: 'staging' });
    expect(
      resolveSandboxDecision(
        {
          ...baseConfig,
          sandbox: true,
          tools: {
            'fetch_url': { enabled: true, fileStaging: { enabled: true } },
          },
        } as ServerConfig,
        baseSettings,
      ),
    ).toEqual({ enabled: false, reason: 'staging' });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: true, requiresStdioOwnerGrant: true }, baseSettings),
    ).toEqual({ enabled: false, reason: 'owner-grant' });
    expect(
      resolveSandboxDecision(
        { ...baseConfig, sandbox: true, proxy: { command: 'proxychains4' } as any },
        baseSettings,
      ),
    ).toEqual({ enabled: false, reason: 'proxy' });
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: true, url: 'https://example.com/mcp' }, baseSettings),
    ).toEqual({ enabled: false, reason: 'not-stdio' });
    expect(shouldRunInSandbox({ ...baseConfig, sandbox: true }, baseSettings)).toBe(true);
  });

  it('resolves general profile eligibility and fallbacks', () => {
    const general = { ...baseConfig, sandbox: { profile: 'general' as const } };
    expect(resolveSandboxDecision(general, baseSettings)).toEqual({
      enabled: true,
      profile: 'general',
    });
    expect(resolveEffectiveRuntimeMode(general, baseSettings)).toBe('general');
    expect(resolveEffectiveRuntimeMode({ ...baseConfig, sandbox: false }, baseSettings)).toBe(
      'local',
    );
    expect(resolveEffectiveRuntimeMode(general, { ...baseSettings, enabled: false })).toBe('local');

    expect(
      resolveSandboxDecision(
        { ...general, perSessionClient: true },
        baseSettings,
      ),
    ).toEqual({ enabled: false, reason: 'per-session-client' });
    expect(resolveEffectiveRuntimeMode({ ...general, perSessionClient: true }, baseSettings)).toBe(
      'local',
    );
    // Existing isolated sandbox behavior for perSessionClient is unchanged.
    expect(
      resolveSandboxDecision({ ...baseConfig, sandbox: true, perSessionClient: true }, baseSettings),
    ).toEqual({ enabled: true, profile: 'sandbox' });

    for (const extra of [
      { credentialTemplate: [{ env: 'X', target: 'env' }] },
      { staging: { adapter: 'ssh' } },
      { requiresStdioOwnerGrant: true },
      { proxy: { command: 'proxychains4' } },
    ]) {
      expect(
        resolveSandboxDecision({ ...general, ...extra } as ServerConfig, baseSettings).enabled,
      ).toBe(false);
    }
  });

  it('generates stable, collision-free slugs and deterministic tokens', () => {
    expect(sandboxSlug('fetch')).toBe(sandboxSlug('fetch'));
    expect(sandboxSlug('fetch')).not.toBe(sandboxSlug('playwright'));
    expect(sandboxSlug('中文服务器')).toMatch(/^server-[0-9a-f]{8}$/);
    expect(sandboxSlug('a/b c')).toMatch(/^[a-z0-9_.-]+$/);
    expect(sandboxAuthToken('fetch')).toHaveLength(64);
    expect(sandboxAuthToken('fetch')).toBe(sandboxAuthToken('fetch'));
    expect(sandboxAuthToken('fetch')).not.toBe(sandboxAuthToken('playwright'));
  });

  it('builds a hardened container spec with mcp-proxy streamable HTTP args', () => {
    const spec = buildSandboxSpec(
      'fetch',
      {
        ...baseConfig,
        sandbox: { image: 'my/sandbox:2', memoryMb: 1024, cpus: 1.5 },
      },
      baseSettings,
      { TZ: 'Asia/Shanghai', NPM_TOKEN: 'secret' },
    );

    expect(spec.image).toBe('my/sandbox:2');
    expect(spec.memoryMb).toBe(1024);
    expect(spec.cpus).toBe(1.5);
    expect(spec.containerName).toBe(`mcphub-sandbox-${sandboxSlug('fetch')}`);
    expect(spec.networkName).toBe(`mcphub-sb-${sandboxSlug('fetch')}`);
    expect(spec.volumeName).toBe(`mcphub-sandbox-home-${sandboxSlug('fetch')}`);

    const cfg = spec.createConfig as any;
    expect(cfg.Image).toBe('my/sandbox:2');
    expect(cfg.Cmd).toEqual([
      '--transport',
      'streamablehttp',
      '--host',
      '0.0.0.0',
      '--port',
      '8000',
      '--stateless',
      '--pass-environment',
      '--auth-bearer-token',
      sandboxAuthToken('fetch'),
      '--allowed-host',
      'mcphub-dind:*',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-time',
    ]);
    expect(cfg.Env).toEqual(
      expect.arrayContaining([
        'TZ=Asia/Shanghai',
        'NPM_TOKEN=secret',
        'npm_config_registry=https://registry.npmmirror.com',
        'UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple',
        'PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple',
        'PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright',
        'PLAYWRIGHT_MCP_SANDBOX=false',
      ]),
    );
    expect(cfg.User).toBe('1000:1000');
    expect(cfg.WorkingDir).toBe('/home/mcp');
    expect(cfg.ExposedPorts).toEqual({ '8000/tcp': {} });
    expect(cfg.Labels).toMatchObject({
      'mcphub.sandbox': '1',
      'mcphub.server': 'fetch',
      'mcphub.kind': 'container',
      'mcphub.config-hash': spec.configHash,
    });
    expect(cfg.HostConfig).toMatchObject({
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 1_500_000_000,
      PidsLimit: 256,
      ShmSize: 256 * 1024 * 1024,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=256m' },
      NetworkMode: spec.networkName,
      PortBindings: { '8000/tcp': [{ HostPort: '' }] },
      Mounts: [{ Type: 'volume', Source: spec.volumeName, Target: '/home/mcp' }],
    });
    expect(spec.networkLabels).toMatchObject({
      'mcphub.sandbox': '1',
      'mcphub.server': 'fetch',
      'mcphub.kind': 'network',
    });
    expect(spec.volumeLabels).toMatchObject({
      'mcphub.sandbox': '1',
      'mcphub.server': 'fetch',
      'mcphub.kind': 'home',
    });
  });

  it('lets server env override default mirrors', () => {
    const spec = buildSandboxSpec('fetch', { ...baseConfig, sandbox: true }, baseSettings, {
      npm_config_registry: 'https://registry.example.test',
    });
    const cfg = spec.createConfig as any;
    expect(cfg.Env).toContain('npm_config_registry=https://registry.example.test');
    expect(cfg.Env).not.toContain('npm_config_registry=https://registry.npmmirror.com');
    expect(cfg.Env).toContain(
      `UV_DEFAULT_INDEX=${'https://pypi.tuna.tsinghua.edu.cn/simple'}`,
    );
  });

  it('changes config hash when env, args, or resource limits change', () => {
    const base = buildSandboxSpec('fetch', { ...baseConfig, sandbox: true }, baseSettings, {
      TZ: 'Asia/Shanghai',
    });
    const envChanged = buildSandboxSpec('fetch', { ...baseConfig, sandbox: true }, baseSettings, {
      TZ: 'UTC',
    });
    const argsChanged = buildSandboxSpec(
      'fetch',
      { ...baseConfig, sandbox: true, args: ['-y', 'other'] },
      baseSettings,
      { TZ: 'Asia/Shanghai' },
    );
    const memChanged = buildSandboxSpec(
      'fetch',
      { ...baseConfig, sandbox: { memoryMb: 2048 } },
      baseSettings,
      { TZ: 'Asia/Shanghai' },
    );
    expect(new Set([base.configHash, envChanged.configHash, argsChanged.configHash, memChanged.configHash]).size).toBe(4);
  });

  it('builds a general container spec with shared network and writable rootfs', () => {
    const isolated = buildSandboxSpec('fetch', { ...baseConfig, sandbox: true }, baseSettings);
    const general = buildSandboxSpec(
      'fetch',
      { ...baseConfig, sandbox: { profile: 'general' } },
      baseSettings,
    );

    expect(general.profile).toBe('general');
    expect(general.containerName).toBe(`mcphub-general-${sandboxSlug('fetch')}`);
    expect(general.networkName).toBe(GENERAL_NETWORK_NAME);
    expect(general.volumeName).toBe(isolated.volumeName);
    expect(general.configHash).not.toBe(isolated.configHash);

    const cfg = general.createConfig as any;
    expect(cfg.Cmd).toEqual((isolated.createConfig as any).Cmd);
    expect(cfg.Labels).toMatchObject({
      'mcphub.sandbox': '1',
      'mcphub.server': 'fetch',
      'mcphub.kind': 'container',
      'mcphub.profile': 'general',
      'mcphub.config-hash': general.configHash,
    });
    expect(cfg.HostConfig).toMatchObject({
      ReadonlyRootfs: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      NetworkMode: GENERAL_NETWORK_NAME,
      PortBindings: { '8000/tcp': [{ HostPort: '' }] },
    });
    expect(cfg.HostConfig).not.toHaveProperty('Tmpfs');
    expect(general.networkLabels).toEqual({
      'mcphub.sandbox': '1',
      'mcphub.kind': 'network',
      'mcphub.scope': 'general',
    });
    expect(general.networkLabels).not.toHaveProperty('mcphub.server');
  });
});
