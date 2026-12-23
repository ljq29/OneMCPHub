import { SandboxService } from '../../src/services/sandbox/sandboxManager.js';
import type { SandboxSettings } from '../../src/services/sandbox/sandboxConfig.js';
import type { DockerEngineClient } from '../../src/services/sandbox/dockerClient.js';
import type { ServerConfig } from '../../src/types/index.js';

const settings: SandboxSettings = {
  enabled: true,
  dockerHost: 'unix:///run/dind.sock',
  image: 'sandbox:test',
  host: 'mcphub-dind',
  defaultMemoryMb: 512,
  defaultCpus: 1,
  pidsLimit: 256,
  defaultEnabled: false,
  startTimeoutMs: 5000,
};

const config: ServerConfig = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', 'tool'],
  sandbox: true,
};

const createFakeClient = () => {
  const client = {
    inspectImage: jest.fn().mockResolvedValue(true),
    pullImage: jest.fn().mockResolvedValue(undefined),
    listContainers: jest.fn().mockResolvedValue([]),
    listNetworks: jest.fn().mockResolvedValue([]),
    inspectContainer: jest.fn(),
    createContainer: jest.fn().mockResolvedValue({ Id: 'container-1' }),
    startContainer: jest.fn().mockResolvedValue(undefined),
    stopContainer: jest.fn().mockResolvedValue(undefined),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    inspectVolume: jest.fn().mockResolvedValue(null),
    createVolume: jest.fn().mockResolvedValue(undefined),
    createNetwork: jest.fn().mockResolvedValue('network-1'),
    removeNetwork: jest.fn().mockResolvedValue(undefined),
    containerLogsTail: jest.fn().mockResolvedValue('mcp-proxy log'),
    followContainerLogs: jest.fn(() => ({ stop: jest.fn() })),
  };
  return client;
};

const runningInspect = (port = '32768') => ({
  State: { Status: 'running', Running: true },
  NetworkSettings: { Ports: { '8000/tcp': [{ HostIp: '0.0.0.0', HostPort: port }] } },
});

const makeService = (
  fake: ReturnType<typeof createFakeClient>,
  waitForReady: (host: string, port: number, timeoutMs: number) => Promise<void> = jest
    .fn()
    .mockResolvedValue(undefined),
) => new SandboxService(fake as unknown as DockerEngineClient, settings, waitForReady);

describe('SandboxService', () => {
  it('creates image, volume, network, container and returns the mcp-proxy URL', async () => {
    const fake = createFakeClient();
    fake.inspectImage.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fake.inspectContainer.mockResolvedValue(runningInspect('32768'));
    const waitForReady = jest.fn().mockResolvedValue(undefined);
    const service = makeService(fake, waitForReady);

    const handle = await service.ensure('fetch', config, { TZ: 'UTC' });

    expect(handle).toMatchObject({
      url: 'http://mcphub-dind:32768/mcp',
      containerId: 'container-1',
    });
    expect(handle.token).toHaveLength(64);
    expect(fake.pullImage).toHaveBeenCalledWith('sandbox:test');
    expect(fake.createVolume).toHaveBeenCalledWith(
      expect.stringContaining('mcphub-sandbox-home-'),
      expect.objectContaining({ 'mcphub.kind': 'home', 'mcphub.server': 'fetch' }),
    );
    expect(fake.createNetwork).toHaveBeenCalledWith(
      expect.stringContaining('mcphub-sb-'),
      expect.objectContaining({ 'mcphub.kind': 'network', 'mcphub.server': 'fetch' }),
    );
    expect(fake.createContainer).toHaveBeenCalledWith(
      expect.stringContaining('mcphub-sandbox-'),
      expect.objectContaining({
        Image: 'sandbox:test',
        Env: expect.arrayContaining(['TZ=UTC']),
        HostConfig: expect.objectContaining({ Memory: 512 * 1024 * 1024, CapDrop: ['ALL'] }),
      }),
    );
    expect(fake.startContainer).toHaveBeenCalledWith('container-1');
    expect(waitForReady).toHaveBeenCalledWith('mcphub-dind', 32768, 5000);
    expect(fake.followContainerLogs).toHaveBeenCalledWith('container-1', expect.any(Function));
  });

  it('reuses a running container whose config hash matches', async () => {
    const fake = createFakeClient();
    const service = makeService(fake);
    fake.inspectContainer.mockResolvedValue(runningInspect('32770'));
    await service.ensure('fetch', config);
    const labels = (fake.createContainer.mock.calls[0][1] as any).Labels;
    fake.listContainers.mockResolvedValue([
      { Id: 'container-1', State: 'running', Labels: labels },
    ]);
    fake.inspectContainer.mockResolvedValue(runningInspect('32770'));

    const second = await service.ensure('fetch', config);
    expect(second.url).toBe('http://mcphub-dind:32770/mcp');
    expect(fake.createContainer).toHaveBeenCalledTimes(1);
    expect(fake.startContainer).toHaveBeenCalledTimes(1);
  });

  it('recreates stale containers when config changes or container is stopped', async () => {
    const fake = createFakeClient();
    fake.listNetworks.mockResolvedValue([
      {
        Id: 'n1',
        Name: 'mcphub-sb-fetch',
        Labels: { 'mcphub.sandbox': '1', 'mcphub.server': 'fetch', 'mcphub.kind': 'network' },
      },
    ]);
    const service = makeService(fake);
    fake.listContainers.mockResolvedValue([
      {
        Id: 'old-container',
        State: 'exited',
        Labels: {
          'mcphub.sandbox': '1',
          'mcphub.server': 'fetch',
          'mcphub.kind': 'container',
          'mcphub.config-hash': 'old-hash',
        },
      },
    ]);
    fake.inspectContainer.mockResolvedValue(runningInspect('32771'));

    const handle = await service.ensure('fetch', config);
    expect(fake.stopContainer).toHaveBeenCalledWith('old-container', 5);
    expect(fake.removeContainer).toHaveBeenCalledWith('old-container', true);
    expect(fake.removeNetwork).toHaveBeenCalled();
    expect(fake.createContainer).toHaveBeenCalled();
    expect(handle.url).toBe('http://mcphub-dind:32771/mcp');
  });

  it('cleans up container and network and includes container logs when start fails', async () => {
    const fake = createFakeClient();
    fake.listNetworks.mockResolvedValue([
      {
        Id: 'n1',
        Name: 'mcphub-sb-fetch',
        Labels: { 'mcphub.sandbox': '1', 'mcphub.server': 'fetch', 'mcphub.kind': 'network' },
      },
    ]);
    fake.startContainer.mockRejectedValue(new Error('boom'));
    const service = makeService(fake);

    await expect(service.ensure('fetch', config)).rejects.toThrow(/failed: boom.*mcp-proxy log/s);
    expect(fake.stopContainer).toHaveBeenCalledWith('container-1', 5);
    expect(fake.removeContainer).toHaveBeenCalledWith('container-1', true);
    expect(fake.removeNetwork).toHaveBeenCalled();
  });

  it('removes managed containers and networks but keeps the home volume', async () => {
    const fake = createFakeClient();
    fake.listContainers.mockResolvedValue([
      {
        Id: 'c1',
        Labels: {
          'mcphub.sandbox': '1',
          'mcphub.server': 'fetch',
          'mcphub.kind': 'container',
        },
      },
    ]);
    fake.listNetworks.mockResolvedValue([
      {
        Id: 'n1',
        Name: 'mcphub-sb-fetch',
        Labels: { 'mcphub.sandbox': '1', 'mcphub.server': 'fetch', 'mcphub.kind': 'network' },
      },
    ]);
    const service = makeService(fake);

    await service.remove('fetch');
    expect(fake.stopContainer).toHaveBeenCalledWith('c1', 5);
    expect(fake.removeContainer).toHaveBeenCalledWith('c1', true);
    expect(fake.removeNetwork).toHaveBeenCalledWith('n1');
    expect(fake.inspectVolume).not.toHaveBeenCalled();
    expect(fake.createVolume).not.toHaveBeenCalled();
  });

  it('cleanupAll removes every managed container and network', async () => {
    const fake = createFakeClient();
    fake.listContainers.mockResolvedValue([
      { Id: 'c1', Labels: { 'mcphub.sandbox': '1', 'mcphub.kind': 'container' } },
      { Id: 'c2', Labels: { 'mcphub.sandbox': '1', 'mcphub.kind': 'container' } },
      { Id: 'other', Labels: {} },
    ]);
    fake.listNetworks.mockResolvedValue([
      { Id: 'n1', Labels: { 'mcphub.sandbox': '1', 'mcphub.kind': 'network' } },
      { Id: 'n2', Labels: { 'mcphub.kind': 'network' } },
    ]);
    const service = makeService(fake);

    await expect(service.cleanupAll()).resolves.toBe(2);
    expect(fake.removeContainer).toHaveBeenCalledTimes(2);
    expect(fake.removeContainer).toHaveBeenCalledWith('c1', true);
    expect(fake.removeContainer).toHaveBeenCalledWith('c2', true);
    expect(fake.removeNetwork).toHaveBeenCalledWith('n1');
    expect(fake.removeNetwork).toHaveBeenCalledTimes(1);
  });
});
