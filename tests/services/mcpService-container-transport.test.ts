const mockEnsureSandbox = jest.fn();
const mockReleaseSandbox = jest.fn();
const mockRemoveSandbox = jest.fn();

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any) => data,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: jest.fn(),
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn(async (username: string) => ({ username, isAdmin: username === 'admin' })),
  })),
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => null),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/services/sandbox/sandboxManager.js', () => ({
  ensureSandbox: (...args: any[]) => mockEnsureSandbox(...args),
  releaseSandbox: (...args: any[]) => mockReleaseSandbox(...args),
  removeSandbox: (...args: any[]) => mockRemoveSandbox(...args),
  cleanupOrphanSandboxes: jest.fn(async () => 0),
}));

const mockHttpClose = jest.fn();
const mockHttpCtor = jest.fn();

jest.mock('../../src/clients/mcpSdkClient.js', () => {
  const actual = jest.requireActual('../../src/clients/mcpSdkClient.js');
  class MockStreamableHTTPClientTransport {
    url: URL;
    options: unknown;
    close = mockHttpClose;
    constructor(url: URL, options?: unknown) {
      this.url = url;
      this.options = options;
      mockHttpCtor(url, options);
    }
  }
  return {
    ...actual,
    StreamableHTTPClientTransport: MockStreamableHTTPClientTransport,
  };
});

const mockStdioClose = jest.fn();
const mockStdioCtor = jest.fn();

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class MockStdioClientTransport {
    options: unknown;
    close = mockStdioClose;
    constructor(options: unknown) {
      this.options = options;
      mockStdioCtor(options);
    }
  },
}));

import { createTransportFromConfig } from '../../src/services/mcpService.js';
import type { ServerConfig } from '../../src/types/index.js';

describe('createTransportFromConfig container profiles', () => {
  const originalSandboxEnabled = process.env.MCP_SANDBOX_ENABLED;

  beforeEach(() => {
    process.env.MCP_SANDBOX_ENABLED = 'true';
    jest.clearAllMocks();
    mockEnsureSandbox.mockResolvedValue({
      url: 'http://mcphub-dind:32800/mcp',
      token: 'tok',
      containerId: 'cid-1',
      containerName: 'mcphub-general-fetch-abc',
      profile: 'general',
    });
    mockReleaseSandbox.mockResolvedValue(undefined);
    mockHttpClose.mockResolvedValue(undefined);
    mockStdioClose.mockResolvedValue(undefined);
  });

  afterAll(() => {
    if (originalSandboxEnabled === undefined) delete process.env.MCP_SANDBOX_ENABLED;
    else process.env.MCP_SANDBOX_ENABLED = originalSandboxEnabled;
  });

  it('creates an HTTP transport for general profile and releases only the container lease on close', async () => {
    const conf: ServerConfig = {
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-time'],
      env: { TZ: 'UTC' },
      sandbox: { profile: 'general' },
    };

    const transport = await createTransportFromConfig('fetch', conf);
    expect(mockEnsureSandbox).toHaveBeenCalledTimes(1);
    expect(mockEnsureSandbox.mock.calls[0][0]).toBe('fetch');
    expect(mockEnsureSandbox.mock.calls[0][1]).toMatchObject({ sandbox: { profile: 'general' } });
    expect(mockHttpCtor).toHaveBeenCalledWith(
      new URL('http://mcphub-dind:32800/mcp'),
      expect.objectContaining({
        requestInit: { headers: { Authorization: 'Bearer tok' } },
      }),
    );
    expect(mockStdioCtor).not.toHaveBeenCalled();

    await transport.close();
    await transport.close();
    expect(mockHttpClose).toHaveBeenCalledTimes(1);
    expect(mockReleaseSandbox).toHaveBeenCalledTimes(1);
    expect(mockReleaseSandbox).toHaveBeenCalledWith('cid-1');
    expect(mockRemoveSandbox).not.toHaveBeenCalled();
  });

  it('falls back to Hub-local stdio for general profile with perSessionClient', async () => {
    const conf: ServerConfig = {
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      sandbox: { profile: 'general' },
      perSessionClient: true,
    };

    const transport = await createTransportFromConfig('fetch', conf);
    expect(mockEnsureSandbox).not.toHaveBeenCalled();
    expect(mockStdioCtor).toHaveBeenCalledTimes(1);
    await transport.close();
    expect(mockStdioClose).toHaveBeenCalled();
  });
});
