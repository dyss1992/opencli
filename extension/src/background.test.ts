import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener<T extends (...args: any[]) => void> = {
  addListener: any;
  removeListener?: any;
};

type MockTab = {
  id: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active?: boolean;
  status?: string;
  groupId?: number;
  pinned?: boolean;
  discarded?: boolean;
};

type MockTabGroup = {
  id: number;
  windowId: number;
  title?: string;
  color?: chrome.tabGroups.ColorEnum;
  collapsed?: boolean;
};

const leaseKey = (surface: 'browser' | 'adapter', session: string): string =>
  `${surface}\u0000${encodeURIComponent(session)}`;
const browserKey = (session: string): string => leaseKey('browser', session);
const adapterKey = (session: string): string => leaseKey('adapter', session);

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createChromeMock() {
  let nextTabId = 10;
  let nextGroupId = 100;
  const storageState: Record<string, unknown> = {};
  const sessionStorageState: Record<string, unknown> = {};
  const tabs: MockTab[] = [
    { id: 1, windowId: 1, url: 'https://automation.example', title: 'automation', active: true, status: 'complete', groupId: -1 },
    { id: 2, windowId: 2, url: 'https://user.example', title: 'user', active: true, status: 'complete', groupId: -1 },
    { id: 3, windowId: 1, url: 'chrome://extensions', title: 'chrome', active: false, status: 'complete', groupId: -1 },
  ];
  const groups: MockTabGroup[] = [];
  let lastFocusedWindowId = 2;

  const removeEmptyGroups = () => {
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      const group = groups[i];
      if (!tabs.some((tab) => tab.groupId === group.id)) groups.splice(i, 1);
    }
  };

  const query = vi.fn(async (queryInfo: { windowId?: number; active?: boolean; lastFocusedWindow?: boolean; groupId?: number } = {}) => {
    return tabs.filter((tab) => {
      if (queryInfo.windowId !== undefined && tab.windowId !== queryInfo.windowId) return false;
      if (queryInfo.lastFocusedWindow && tab.windowId !== lastFocusedWindowId) return false;
      if (queryInfo.active !== undefined && !!tab.active !== queryInfo.active) return false;
      if (queryInfo.groupId !== undefined && tab.groupId !== queryInfo.groupId) return false;
      return true;
    });
  });
  const create = vi.fn(async ({ windowId, url, active }: { windowId?: number; url?: string; active?: boolean }) => {
    const tab: MockTab = {
      id: nextTabId++,
      windowId: windowId ?? 999,
      url,
      title: url ?? 'blank',
      active: !!active,
      status: 'complete',
      groupId: -1,
    };
    tabs.push(tab);
    return tab;
  });
  const update = vi.fn(async (tabId: number, updates: { active?: boolean; url?: string }) => {
    const tab = tabs.find((entry) => entry.id === tabId);
    if (!tab) throw new Error(`Unknown tab ${tabId}`);
    if (updates.active !== undefined) tab.active = updates.active;
    if (updates.url !== undefined) tab.url = updates.url;
    return tab;
  });

  const chrome = {
    tabs: {
      query,
      create,
      update,
      remove: vi.fn(async (_tabId: number) => {}),
      get: vi.fn(async (tabId: number) => {
        const tab = tabs.find((entry) => entry.id === tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        return tab;
      }),
      move: vi.fn(async (tabId: number, moveProps: { windowId: number; index: number }) => {
        const tab = tabs.find((entry) => entry.id === tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        tab.windowId = moveProps.windowId;
        tab.groupId = -1;
        removeEmptyGroups();
        return tab;
      }),
      group: vi.fn(async (options: { tabIds?: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) => {
        const tabIds = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds].filter((id): id is number => typeof id === 'number');
        let groupId = options.groupId;
        if (groupId === undefined) {
          groupId = nextGroupId++;
          groups.push({
            id: groupId,
            windowId: options.createProperties?.windowId ?? tabs.find((tab) => tab.id === tabIds[0])?.windowId ?? 1,
            collapsed: false,
          });
        }
        for (const tabId of tabIds) {
          const tab = tabs.find((entry) => entry.id === tabId);
          if (!tab) throw new Error(`Unknown tab ${tabId}`);
          tab.groupId = groupId;
          const group = groups.find((entry) => entry.id === groupId);
          if (group) tab.windowId = group.windowId;
        }
        removeEmptyGroups();
        return groupId;
      }),
      ungroup: vi.fn(async (tabIds: number | number[]) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tabId of ids) {
          const tab = tabs.find((entry) => entry.id === tabId);
          if (tab) tab.groupId = -1;
        }
        removeEmptyGroups();
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } as Listener<(id: number, info: chrome.tabs.TabChangeInfo) => void>,
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() } as Listener<(tabId: number) => void>,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: vi.fn(async (groupId: number) => {
        const group = groups.find((entry) => entry.id === groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        return group;
      }),
      query: vi.fn(async (queryInfo: { windowId?: number; title?: string; color?: chrome.tabGroups.ColorEnum } = {}) => groups.filter((group) => {
        if (queryInfo.windowId !== undefined && group.windowId !== queryInfo.windowId) return false;
        if (queryInfo.title !== undefined && group.title !== queryInfo.title) return false;
        if (queryInfo.color !== undefined && group.color !== queryInfo.color) return false;
        return true;
      })),
      update: vi.fn(async (groupId: number, updates: { title?: string; color?: chrome.tabGroups.ColorEnum; collapsed?: boolean }) => {
        const group = groups.find((entry) => entry.id === groupId);
        if (!group) throw new Error(`Unknown group ${groupId}`);
        Object.assign(group, updates);
        return group;
      }),
    },
    debugger: {
      getTargets: vi.fn(async () => tabs.map(t => ({
        type: 'page',
        id: `target-${t.id}`,
        tabId: t.id,
        url: t.url ?? '',
        title: t.title ?? '',
        attached: false,
      }))),
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(),
      onDetach: { addListener: vi.fn() } as Listener<(source: { tabId?: number }) => void>,
      onEvent: { addListener: vi.fn() } as Listener<(source: any, method: string, params: any) => void>,
    },
    windows: {
      get: vi.fn(async (windowId: number): Promise<{ id: number; type?: string; focused: boolean }> => ({ id: windowId, type: 'normal', focused: windowId === lastFocusedWindowId })),
      create: vi.fn(async ({ url, focused, width, height, type }: any) => ({ id: 1, url, focused, width, height, type })),
      remove: vi.fn(async (_windowId: number) => {}),
      onRemoved: { addListener: vi.fn() } as Listener<(windowId: number) => void>,
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn() } as Listener<(alarm: { name: string }) => void>,
    },
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: storageState[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(storageState, items);
        }),
        remove: vi.fn(async (key: string) => {
          delete storageState[key];
        }),
      },
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionStorageState[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(sessionStorageState, items);
        }),
      },
    },
    runtime: {
      onInstalled: { addListener: vi.fn() } as Listener<() => void>,
      onStartup: { addListener: vi.fn() } as Listener<() => void>,
      onMessage: { addListener: vi.fn() } as Listener<(msg: unknown, sender: unknown, sendResponse: (value: unknown) => void) => void>,
      getManifest: vi.fn(() => ({ version: 'test-version' })),
      getURL: vi.fn((path: string) => `chrome-extension://opencli/${path}`),
    },
    cookies: {
      getAll: vi.fn(async () => []),
    },
  };

  return {
    chrome,
    tabs,
    groups,
    query,
    create,
    update,
    setLastFocusedWindowId: (windowId: number) => { lastFocusedWindowId = windowId; },
  };
}

describe('background tab isolation', () => {
  beforeEach(() => {
    vi.doUnmock('./cdp');
    vi.resetModules();
    vi.useRealTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    // Most tests exercise tab/session behavior, not daemon reconnect cadence.
    // Keep the startup ping pending unless a test explicitly controls it.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  });

  afterEach(async () => {
    vi.useRealTimers();
    // Let each module's fire-and-forget startup recovery + connect() settle
    // under THIS test's fetch stub. Otherwise a slow recovery can spill its
    // connect into the next test and open a stray socket against that test's
    // stub, corrupting the shared MockWebSocket.instances count.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lists only automation-window web tabs', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs({ id: '1', action: 'tabs', op: 'list', session: adapterKey('twitter') }, adapterKey('twitter'));

    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      {
        index: 0,
        page: 'target-1',
        url: 'https://automation.example',
        title: 'automation',
        active: true,
      },
    ]);
  });

  it('lists cross-origin frames in the same order exposed by snapshot [F#] markers', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              {
                frame: { id: 'same-origin-parent', url: 'https://main.example/embed' },
                childFrames: [
                  {
                    frame: { id: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
                    childFrames: [
                      {
                        frame: { id: 'hidden-descendant', url: 'https://x.example/inner' },
                      },
                    ],
                  },
                ],
              },
              {
                frame: { id: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
              },
            ],
          },
        };
      }
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });

    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      { index: 0, frameId: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
      { index: 1, frameId: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
    ]);
  });

  it('does not parse lease-key separators from command session fields', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    expect(mod.__test__.getSessionName(adapterKey('twitter'))).toBe(adapterKey('twitter'));
    expect(mod.__test__.getCommandSurface({ session: adapterKey('twitter') })).toBe('browser');
    expect(mod.__test__.getCommandSurface({ session: browserKey('work'), surface: 'adapter' })).toBe('adapter');
  });

  it('routes structured command session and surface fields without encoded lease keys', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'structured-cdp',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Accessibility.enable',
      {},
    );
  });

  it('does not route encoded adapter lease keys through the command session backdoor', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'encoded-session',
      action: 'cdp',
      session: adapterKey('twitter'),
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      surface: 'adapter',
      session: 'twitter',
    }));
    expect(mod.__test__.getSession(browserKey(adapterKey('twitter')))).toEqual(expect.objectContaining({
      surface: 'browser',
      session: adapterKey('twitter'),
    }));
  });

  it('allows Accessibility.enable through the guarded CDP passthrough', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'ax-enable',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Accessibility.enable',
      {},
    );
  });

  it('routes frame-target CDP passthrough calls through the iframe target', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Target.sendMessageToTarget') return {};
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const sendCommandInFrameTarget = vi.fn(async () => ({ nodes: [] }));
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      ensureAttached: vi.fn(async () => {}),
      sendCommandInFrameTarget,
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'frame-ax',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.getFullAXTree',
      cdpParams: { frameId: 'cross-frame', sessionId: 'target', targetUrl: 'https://frame.test/' },
    });

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ nodes: [] }),
    }));
    expect(sendCommandInFrameTarget).toHaveBeenCalledWith(
      1,
      'cross-frame',
      'Accessibility.getFullAXTree',
      {},
      false,
      30_000,
      'https://frame.test/',
    );
  });

  it('routes wait-download commands to the download observer', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const waitForDownload = vi.fn(async () => ({
      downloaded: true,
      filename: '/tmp/receipt.pdf',
      state: 'complete',
      elapsedMs: 12,
    }));
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      waitForDownload,
    }));

    const mod = await import('./background');
    const result = await mod.__test__.handleCommand({
      id: 'download',
      action: 'wait-download',
      pattern: 'receipt',
      timeoutMs: 1234,
      session: 'mercury',
      surface: 'adapter',
    });

    expect(result).toEqual({
      id: 'download',
      ok: true,
      data: {
        downloaded: true,
        filename: '/tmp/receipt.pdf',
        state: 'complete',
        elapsedMs: 12,
      },
    });
    expect(waitForDownload).toHaveBeenCalledWith('receipt', 1234);
  });

  it('routes exec frameIndex through the same cross-origin frame ordering as handleFrames', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const evaluateInFrame = vi.fn(async () => 'frame-result');
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      evaluateAsync: vi.fn(async () => 'main-result'),
      evaluateInFrame,
      getFrameTree: vi.fn(async () => ({
        frameTree: {
          frame: { id: 'root', url: 'https://main.example/' },
          childFrames: [
            {
              frame: { id: 'same-origin-parent', url: 'https://main.example/embed' },
              childFrames: [
                { frame: { id: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' } },
              ],
            },
            {
              frame: { id: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
            },
          ],
        },
      })),
      screenshot: vi.fn(),
      setFileInputFiles: vi.fn(),
      insertText: vi.fn(),
      startNetworkCapture: vi.fn(),
      readNetworkCapture: vi.fn(async () => []),
      ensureAttached: vi.fn(),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const listResult = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });
    const execResult = await mod.__test__.handleCommand({
      id: 'exec-in-frame',
      action: 'exec',
      code: 'document.title',
      frameIndex: 0,
      session: 'twitter',
      surface: 'adapter',
    });

    expect(listResult.ok).toBe(true);
    expect(listResult.data).toEqual([
      { index: 0, frameId: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
      { index: 1, frameId: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
    ]);
    expect(execResult.ok).toBe(true);
    // Fifth arg is the CDP deadline derived from cmd.timeout (undefined here — no timeout on the command).
    expect(evaluateInFrame).toHaveBeenCalledWith(1, 'document.title', 'cross-origin-nested', false, undefined);
  });

  it('derives the CDP deadline from cmd.timeout for exec (timeout*1000 - 5s, floor 10s)', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const evaluateAsync = vi.fn(async () => 'main-result');
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      evaluateAsync,
      evaluateInFrame: vi.fn(),
      getFrameTree: vi.fn(),
      screenshot: vi.fn(),
      setFileInputFiles: vi.fn(),
      insertText: vi.fn(),
      startNetworkCapture: vi.fn(),
      readNetworkCapture: vi.fn(async () => []),
      ensureAttached: vi.fn(),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    // 120s transport timeout → 115s CDP deadline
    await mod.__test__.handleCommand({
      id: 'exec-with-timeout',
      action: 'exec',
      code: '1',
      session: 'twitter',
      surface: 'adapter',
      timeout: 120,
    });
    expect(evaluateAsync).toHaveBeenLastCalledWith(1, '1', false, 115_000);

    // Tiny transport timeout → clamped to the 10s floor
    await mod.__test__.handleCommand({
      id: 'exec-with-tiny-timeout',
      action: 'exec',
      code: '1',
      session: 'twitter',
      surface: 'adapter',
      timeout: 8,
    });
    expect(evaluateAsync).toHaveBeenLastCalledWith(1, '1', false, 10_000);
  });

  it('creates new tabs inside the automation container', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs({ id: '2', action: 'tabs', op: 'new', url: 'https://new.example', session: adapterKey('twitter') }, adapterKey('twitter'));

    expect(result.ok).toBe(true);
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'https://new.example', active: true });
  });

  it('reuses the initial container tab for first tab-new lease instead of leaving a blank tab', async () => {
    const { chrome, create, update } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleTabs(
      { id: 'first-new', action: 'tabs', op: 'new', url: 'https://first.example', session: browserKey('default') },
      browserKey('default'),
    );

    expect(result.ok).toBe(true);
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'about:blank' }));
    expect(update).toHaveBeenCalledWith(1, { url: 'https://first.example' });
    expect(create).not.toHaveBeenCalled();
  });

  it('does not adopt a saved OpenCLI group in a user window after the owned window is gone', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'New Tab', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const targetTabId = await mod.__test__.resolveTabId(undefined, browserKey('restored-group'), 'https://target.example');

    expect(targetTabId).not.toBe(70);
    expect(tabs.find((tab) => tab.id === 70)).toMatchObject({ url: 'about:blank', groupId: 400 });
    expect(groups.find((group) => group.id === 400)).toMatchObject({ windowId: 7, title: 'OpenCLI Browser' });
    expect(chrome.windows.create).toHaveBeenCalled();
  });

  it('does not reuse a user window tab when a stale container window id survives recovery', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'New Tab', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    const targetTabId = await mod.__test__.resolveTabId(undefined, browserKey('stale-window'), 'https://target.example');

    expect(targetTabId).not.toBe(70);
    expect(tabs.find((tab) => tab.id === 70)).toMatchObject({ url: 'about:blank', groupId: 400 });
    expect(groups.find((group) => group.id === 400)).toMatchObject({ windowId: 7, title: 'OpenCLI Browser' });
    expect(chrome.windows.create).toHaveBeenCalled();
  });

  it('recovers a marked idle window after session storage is cleared', async () => {
    const { chrome, tabs, groups, update } = createChromeMock();
    const token = '00000000-0000-4000-8000-000000000001';
    const url = `chrome-extension://opencli/idle.html#${token}`;
    tabs.push({ id: 70, windowId: 7, url, active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Renamed', color: 'blue', collapsed: false });
    await chrome.storage.local.set({ opencli_idle_interactive_v1: token });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getInteractiveContainer().windowId).toBe(7);
    expect(await mod.__test__.resolveTabId(undefined, browserKey('restored'), 'https://target.example')).toBe(70);
    expect(update).toHaveBeenCalledWith(70, { url: 'https://target.example' });
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect((await chrome.storage.local.get('opencli_idle_interactive_v1')).opencli_idle_interactive_v1).toBeUndefined();
  });

  it.each(['startup', 'update'])('never adopts an unmarked user-only saved group after %s', async (event) => {
    const { chrome, tabs, groups, update } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'https://user.example/unsaved-form', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    if (event === 'startup') chrome.runtime.onStartup.addListener.mock.calls[0][0]();
    else (chrome.runtime.onInstalled.addListener.mock.calls[0][0] as Function)({ reason: 'update' });
    await mod.__test__.reconcileTargetLeaseRegistry();
    await mod.__test__.resolveTabId(undefined, browserKey('review-startup'), 'https://target.example');
    expect(tabs.find(tab => tab.id === 70)?.url).toBe('https://user.example/unsaved-form');
    expect(update).not.toHaveBeenCalledWith(70, expect.anything());
  });

  it('marks the last interactive placeholder and recovers it after worker reload', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'https://automation.example', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    let mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    mod.__test__.setSession(browserKey('owned'), { windowId: 7, owned: true, preferredTabId: 70 });
    await mod.__test__.handleCommand({ id: 'close', action: 'close-window', session: 'owned', surface: 'browser' });
    expect(tabs.find(tab => tab.id === 70)?.url).toMatch(/^chrome-extension:\/\/opencli\/idle.html#/);
    await chrome.storage.session.set({ opencli_target_lease_registry_v2: undefined });
    vi.resetModules();
    mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(await mod.__test__.resolveTabId(undefined, browserKey('again'), 'https://target.example')).toBe(70);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates owned group recovery errors instead of creating a replacement window', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    groups[0].title = '';
    chrome.tabGroups.update.mockRejectedValueOnce(new Error('group update failed'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('recovery-error'), 'https://target.example'))
      .rejects.toThrow('group update failed');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates cached window inspection errors instead of creating a replacement window', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('window-inspection-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates owned group candidate inspection errors instead of treating the group as missing', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.get
      .mockResolvedValueOnce({ id: 7, focused: false })
      .mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('candidate-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('retains owned group ids when group inspection fails unexpectedly', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.tabGroups.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('group-inspection-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(mod.__test__.getInteractiveContainer().groupIds).toContain(400);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates untitled owned group scan errors before creating a replacement window', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [] },
          automation: { windowId: null },
        },
        leases: {
          [browserKey('scan-error')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'interactive',
            idleDeadlineAt: Date.now() + 30_000,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.tabGroups.query.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.ensureOwnedContainerGroup('interactive', null, []))
      .rejects.toThrow('permission denied');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates owned tab inspection errors instead of completing group recovery', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'blank', active: true, status: 'complete', groupId: -1 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.tabs.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.ensureOwnedContainerGroup('interactive', 7, [70]))
      .rejects.toThrow('permission denied');

    expect(chrome.tabs.group).not.toHaveBeenCalledWith({ groupId: 400, tabIds: [70] });
  });

  it('closes a tab by page identity', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs(
      { id: 'close-by-page', action: 'tabs', op: 'close', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'close-by-page',
      ok: true,
      data: { closed: 'target-1' },
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
  });

  it('closes an exact non-preferred owned page without releasing the preferred lease', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({ id: 10, windowId: 1, url: 'https://fresh.example', title: 'fresh', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 10 });

    const result = await mod.__test__.handleTabs(
      { id: 'close-old', action: 'tabs', op: 'close', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'close-old',
      ok: true,
      data: { closed: 'target-1' },
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(10, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(10);
  });

  it.each([
    ['cross-window', 'target-2'],
    ['stale', 'target-999'],
  ])('rejects an exact %s page without closing the preferred page', async (_label, page) => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleTabs(
      { id: 'reject-close', action: 'tabs', op: 'close', session: adapterKey('twitter'), page },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({ id: 'reject-close', ok: false }));
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(1, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(1);
  });

  it('keeps legacy implicit close bound to the preferred page', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleTabs(
      { id: 'implicit-close', action: 'tabs', op: 'close', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual({ id: 'implicit-close', ok: true, data: { closed: 'target-1' } });
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('selecting an exact owned page restores it as the preferred lease target', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({ id: 10, windowId: 1, url: 'https://fresh.example', title: 'fresh', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 10 });

    const result = await mod.__test__.handleTabs(
      { id: 'restore-old', action: 'tabs', op: 'select', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({ id: 'restore-old', ok: true, page: 'target-1' }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(1);
  });

  it.each([
    ['navigate', 'new-window'], ['navigate', 'placeholder'], ['navigate', 'new-tab'], ['navigate', 'existing-tab'],
    ['tabs', 'new-window'], ['tabs', 'placeholder'], ['tabs', 'new-tab'],
  ] as const)('starts one slow navigation for %s with a %s lease', async (action, mode) => {
    vi.useFakeTimers();
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'about:blank';
    const target = 'https://slow.example/start';
    const redirected = 'https://slow.example/done';
    const requests: string[] = [];
    const listeners = new Set<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void>();
    chrome.tabs.onUpdated.addListener = vi.fn(fn => { listeners.add(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn(fn => { listeners.delete(fn); });
    const navigate = (tab: MockTab, url: string) => {
      if (url === target) {
        requests.push(url);
        if (tab.pendingUrl === url) throw new Error('Navigation rejected.');
        tab.pendingUrl = url;
        tab.status = 'loading';
        setTimeout(() => {
          tab.url = redirected;
          tab.pendingUrl = undefined;
          tab.title = 'Done';
          tab.status = 'complete';
          for (const listener of listeners) listener(tab.id, { status: 'complete' }, tab as chrome.tabs.Tab);
        }, 1200);
      } else {
        tab.url = url;
        tab.status = 'complete';
      }
      return { ...tab };
    };
    chrome.tabs.update = vi.fn(async (id: number, updates: { url?: string; active?: boolean }) => {
      const tab = tabs.find(t => t.id === id)!;
      return updates.url ? navigate(tab, updates.url) : { ...tab };
    });
    chrome.tabs.create = vi.fn(async ({ windowId, url, active }) => {
      const tab: MockTab = { id: 10, windowId: windowId!, url: 'about:blank', active, groupId: -1 };
      tabs.push(tab);
      return navigate(tab, url!);
    });
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }) => {
      navigate(tabs[0], url);
      return { id: 1, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const initialListeners = listeners.size;
    const key = adapterKey('slow');
    if (mode === 'placeholder') mod.__test__.setAutomationWindowId(key, 1);
    if (mode === 'new-tab') mod.__test__.setSession(adapterKey('busy'), { windowId: 1, owned: true, preferredTabId: 1 });
    if (mode === 'existing-tab') mod.__test__.setSession(key, { windowId: 1, owned: true, preferredTabId: 1 });
    const result = mod.__test__.handleCommand({ id: 'slow-nav', action, op: 'new', url: target, session: 'slow', surface: 'adapter' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({ ok: true });
    if (action === 'navigate') expect(await result).toMatchObject({ data: { url: redirected, title: 'Done', timedOut: false } });
    expect(requests).toEqual([target]);
    expect(listeners.size).toBe(initialListeners);
  });

  it('treats normalized same-url navigate as already complete', async () => {
    const { chrome, tabs, update } = createChromeMock();
    tabs[0].url = 'https://www.bilibili.com/';
    tabs[0].title = 'bilibili';
    tabs[0].status = 'complete';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleNavigate(
      { id: 'same-url', action: 'navigate', url: 'https://www.bilibili.com', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'same-url',
      ok: true,
      page: 'target-1',
      data: {
        title: 'bilibili',
        url: 'https://www.bilibili.com/',
        timedOut: false,
      },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps the debugger attached during navigation when network capture is active', async () => {
    const { chrome, tabs } = createChromeMock();
    const onUpdatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated.addListener = vi.fn((fn) => { onUpdatedListeners.push(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn((fn) => {
      const idx = onUpdatedListeners.indexOf(fn);
      if (idx >= 0) onUpdatedListeners.splice(idx, 1);
    });
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { active?: boolean; url?: string }) => {
      const tab = tabs.find((entry) => entry.id === tabId);
      if (!tab) throw new Error(`Unknown tab ${tabId}`);
      if (updates.active !== undefined) tab.active = updates.active;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...onUpdatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    vi.stubGlobal('chrome', chrome);

    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => true),
      detach: detachMock,
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleNavigate(
      { id: 'capture-nav', action: 'navigate', url: 'https://eos.douyin.com/livesite/live/current', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result.ok).toBe(true);
    expect(detachMock).not.toHaveBeenCalled();
  });

  it('accepts a beforeunload leave dialog raised by navigation, then releases the debugger', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0] = { ...tabs[0], url: 'https://creator.example/draft', title: 'draft', status: 'complete' };
    const dialogListeners: Array<(source: { tabId?: number }, method: string, params: unknown) => unknown> = [];
    chrome.debugger.onEvent = { addListener: vi.fn((fn) => { dialogListeners.push(fn); }) };
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    const order: string[] = [];
    const navigationListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated.addListener = vi.fn((fn) => { navigationListeners.push(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn((fn) => {
      const idx = navigationListeners.indexOf(fn);
      if (idx >= 0) navigationListeners.splice(idx, 1);
    });
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { url?: string }) => {
      const tab = tabs.find((entry) => entry.id === tabId)!;
      order.push('navigate');
      // Chrome raises the outgoing document's leave-confirmation dialog while
      // the navigation starts. Only a still-attached CDP session can accept it.
      for (const listener of [...dialogListeners]) {
        await listener({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
      }
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...navigationListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    chrome.debugger.detach = vi.fn(async () => { order.push('detach'); });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    // Registered by background's initialize(); attaching through the same
    // module instance is what arms Page.enable for dialog auto-accept.
    const cdp = await import('./cdp');
    await cdp.ensureAttached(1);
    // The forced detach inside ensureAttached is attach plumbing, not part of
    // the navigation lifecycle under test.
    order.length = 0;
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleNavigate(
      { id: 'leave-dialog', action: 'navigate', url: 'https://creator.example/published', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({ ok: true, data: expect.objectContaining({ timedOut: false }) }));
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Page.handleJavaScriptDialog',
      { accept: true },
    );
    // The session must outlive the dialog and be released only once the load settles.
    expect(order).toEqual(['navigate', 'detach']);
  });

  it('does not release the debugger after navigation when capture was armed mid-load', async () => {
    const { chrome, tabs } = createChromeMock();
    let captureArmed = false;
    const onUpdatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated.addListener = vi.fn((fn) => { onUpdatedListeners.push(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn((fn) => {
      const idx = onUpdatedListeners.indexOf(fn);
      if (idx >= 0) onUpdatedListeners.splice(idx, 1);
    });
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { url?: string }) => {
      const tab = tabs.find((entry) => entry.id === tabId)!;
      // Another command arms network capture while this load is in flight.
      captureArmed = true;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...onUpdatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    vi.stubGlobal('chrome', chrome);

    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => captureArmed),
      detach: detachMock,
    }));

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleNavigate(
      { id: 'capture-mid-load', action: 'navigate', url: 'https://eos.douyin.com/livesite/live/current', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result.ok).toBe(true);
    expect(detachMock).not.toHaveBeenCalled();
  });

  it('still releases the debugger when the navigation request is rejected', async () => {
    const { chrome } = createChromeMock();
    const order: string[] = [];
    chrome.tabs.update = vi.fn(async () => {
      order.push('navigate');
      throw new Error('Navigation rejected.');
    });
    vi.stubGlobal('chrome', chrome);

    const detachMock = vi.fn(async () => { order.push('detach'); });
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: detachMock,
    }));

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    await expect(mod.__test__.handleNavigate(
      { id: 'rejected-nav', action: 'navigate', url: 'https://rejected.example/', session: adapterKey('twitter') },
      adapterKey('twitter'),
    )).rejects.toThrow('Navigation rejected.');

    expect(order).toEqual(['navigate', 'detach']);
  });

  it('keeps hash routes distinct when comparing target URLs', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    expect(mod.__test__.isTargetUrl('https://example.com/', 'https://example.com')).toBe(true);
    expect(mod.__test__.isTargetUrl('https://example.com/#feed', 'https://example.com/#settings')).toBe(false);
    expect(mod.__test__.isTargetUrl('https://example.com/app/', 'https://example.com/app')).toBe(false);
  });

  it('returns the persisted profile contextId from popup status', async () => {
    const { chrome } = createChromeMock();
    await chrome.storage.local.set({ opencli_context_id_v1: 'abc123xy' });
    vi.stubGlobal('chrome', chrome);

    await import('./background');
    const onMessageListener = chrome.runtime.onMessage.addListener.mock.calls[0][0];
    const sendResponse = vi.fn();

    const keepAlive = onMessageListener({ type: 'getStatus' }, {}, sendResponse);

    expect(keepAlive).toBe(true);
    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({
        contextId: 'abc123xy',
      }));
    });
  });

  it('keeps the active daemon connection when a superseded WebSocket closes later', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await import('./background');
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const firstWs = MockWebSocket.instances[0];
    firstWs.readyState = 3;

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: 'keepalive' });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(2);
    });
    const secondWs = MockWebSocket.instances[1];
    secondWs.readyState = MockWebSocket.OPEN;

    firstWs.onclose?.();
    secondWs.onmessage?.({
      data: JSON.stringify({
        id: 'sessions-after-stale-close',
        action: 'tabs',
        op: 'list',
        session: 'work',
        surface: 'browser',
      }),
    });

    await vi.waitFor(() => {
      expect(secondWs.sent.some((entry) => entry.includes('sessions-after-stale-close'))).toBe(true);
    });
  });

  it('coalesces concurrent daemon connection attempts while the probe is in flight', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const ping = deferred<{ ok: boolean }>();
    const fetchMock = vi.fn(() => ping.promise);
    vi.stubGlobal('fetch', fetchMock);

    await import('./background');
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: 'keepalive' });
    await onAlarmListener({ name: 'keepalive' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(0);

    ping.resolve({ ok: true });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
  });

  it('uses the production-safe 30s keepalive alarm period', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    await import('./background');

    expect(chrome.alarms.create).toHaveBeenCalledWith('keepalive', { periodInMinutes: 0.5 });
  });

  it('reconnect delay backs off exponentially with a 15s cap and resets on success', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    const mod = await import('./background');
    mod.__test__.resetReconnectState();

    mod.__test__.setReconnectAttempts(0);
    const first = mod.__test__.nextReconnectDelayMs();
    expect(first).toBeGreaterThanOrEqual(1_000);
    expect(first).toBeLessThan(1_500);

    mod.__test__.setReconnectAttempts(3);
    const fourth = mod.__test__.nextReconnectDelayMs();
    expect(fourth).toBeGreaterThanOrEqual(8_000);
    expect(fourth).toBeLessThan(8_500);

    mod.__test__.setReconnectAttempts(10);
    const capped = mod.__test__.nextReconnectDelayMs();
    expect(capped).toBeGreaterThanOrEqual(15_000);
    expect(capped).toBeLessThan(15_500);
  });

  it('a successful daemon ping resets the backoff before the WebSocket attempt', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    const mod = await import('./background');
    mod.__test__.resetReconnectState();
    mod.__test__.setReconnectAttempts(5);

    await mod.__test__.connectForTest();

    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    expect(mod.__test__.getReconnectAttempts()).toBe(0);
  });

  it('pings without credentials and logs a non-OK status instead of swallowing it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, status: 431 }));
    vi.stubGlobal('fetch', fetchMock);

    await import('./background');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });

    // The ping must not attach the localhost cookie jar — that is what pushes
    // the request past Node's header limit and makes the daemon answer 431.
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'omit' });
    // A non-OK ping must be logged, not silently swallowed.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 431'));
    // The WebSocket must not be attempted after a failed ping.
    expect(MockWebSocket.instances).toHaveLength(0);

    warnSpy.mockRestore();
  });

  it('ignores daemon commands delivered to a superseded WebSocket', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await import('./background');
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const firstWs = MockWebSocket.instances[0];
    firstWs.readyState = MockWebSocket.OPEN;

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    firstWs.readyState = MockWebSocket.CLOSED;
    await onAlarmListener({ name: 'keepalive' });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(2);
    });
    firstWs.readyState = MockWebSocket.OPEN;

    await firstWs.onmessage?.({
      data: JSON.stringify({
        id: 'stale-command',
        action: 'tabs',
        op: 'list',
        session: 'work',
        surface: 'browser',
      }),
    });

    expect(firstWs.sent.some((entry) => entry.includes('stale-command'))).toBe(false);
  });

  it('can execute concurrently on two pages in the same session', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({
      id: 4,
      windowId: 1,
      url: 'https://automation-2.example',
      title: 'automation-2',
      active: false,
      status: 'complete',
    });
    vi.stubGlobal('chrome', chrome);

    let inFlight = 0;
    let maxInFlight = 0;
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      evaluateAsync: vi.fn(async (tabId: number, code: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 30));
        inFlight--;
        return { tabId, code };
      }),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const [first, second] = await Promise.all([
      mod.__test__.handleExec({ id: 'p1', action: 'exec', session: adapterKey('twitter'), page: 'target-1', code: 'window.__task = 1' }, adapterKey('twitter')),
      mod.__test__.handleExec({ id: 'p2', action: 'exec', session: adapterKey('twitter'), page: 'target-4', code: 'window.__task = 2' }, adapterKey('twitter')),
    ]);

    expect(first).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-1',
      data: { tabId: 1, code: 'window.__task = 1' },
    }));
    expect(second).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-4',
      data: { tabId: 4, code: 'window.__task = 2' },
    }));
    expect(maxInFlight).toBe(2);
  });

  it('can execute concurrently across two sessions in the shared container window', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    let inFlight = 0;
    let maxInFlight = 0;
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      evaluateAsync: vi.fn(async (tabId: number, code: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 30));
        inFlight--;
        return { tabId, code };
      }),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);
    mod.__test__.setAutomationWindowId(adapterKey('zhihu'), 2);

    const [first, second] = await Promise.all([
      mod.__test__.handleExec({ id: 'w1', action: 'exec', session: adapterKey('twitter'), code: 'window.__window = 1' }, adapterKey('twitter')),
      mod.__test__.handleExec({ id: 'w2', action: 'exec', session: adapterKey('zhihu'), code: 'window.__window = 2' }, adapterKey('zhihu')),
    ]);

    expect(first).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-1',
      data: expect.objectContaining({ tabId: 1, code: 'window.__window = 1' }),
    }));
    expect(second).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-10',
      data: expect.objectContaining({ tabId: 10, code: 'window.__window = 2' }),
    }));
    expect(maxInFlight).toBe(2);
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'about:blank', active: true });
  });

  it('releases owned sessions without closing the shared container', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));
    await mod.__test__.resolveTabId(undefined, adapterKey('second'));
    expect(mod.__test__.getSession(adapterKey('second'))).toEqual(expect.objectContaining({ preferredTabId: 10 }));

    const closeSecond = await mod.__test__.handleCommand({ id: 'close-second', action: 'close-window', session: 'second', surface: 'adapter' });
    expect(closeSecond).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.tabs.remove).toHaveBeenCalledWith(10);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(10, { url: 'about:blank', active: true });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('first'))).not.toBeNull();
    expect(mod.__test__.getSession(adapterKey('second'))).toBeNull();

    await mod.__test__.handleCommand({ id: 'close-first', action: 'close-window', session: 'first', surface: 'adapter' });
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('opts into closing only the owned tab, preserving user pages and other sessions', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    chrome.tabs.remove.mockImplementation(async (id: number) => {
      const index = tabs.findIndex(tab => tab.id === id);
      if (index >= 0) tabs.splice(index, 1);
    });
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('first'));
    await mod.__test__.resolveTabId(undefined, browserKey('second'));
    const firstTab = mod.__test__.getSession(browserKey('first'))!.preferredTabId!;
    const secondTab = mod.__test__.getSession(browserKey('second'))!.preferredTabId!;
    const result = await mod.__test__.handleCommand({
      id: 'close-owned', action: 'close-owned-tab', session: 'first',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(chrome.tabs.ungroup).toHaveBeenCalledWith(firstTab);
    expect(chrome.tabs.ungroup.mock.invocationCallOrder[0]).toBeLessThan(chrome.tabs.remove.mock.invocationCallOrder[0]);
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(firstTab);
    expect(tabs.some(tab => tab.id === firstTab)).toBe(false);
    expect(tabs.some(tab => tab.id === secondTab)).toBe(true);
    expect(tabs.some(tab => tab.url === 'https://user.example')).toBe(true);
    expect(mod.__test__.getSession(browserKey('first'))).toBeNull();
    expect(mod.__test__.getSession(browserKey('second'))).not.toBeNull();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    const again = await mod.__test__.handleCommand({
      id: 'close-again', action: 'close-owned-tab', session: 'first',
    });
    expect(again).toMatchObject({ ok: true, data: { tabCleanup: 'no-owned-tab' } });
    expect(chrome.tabs.remove).toHaveBeenCalledTimes(1);
  });

  it.each(['ungroup', 'remove'] as const)('keeps ownership and reports failure when tabs.%s rejects', async (operation) => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('retry'));
    const session = mod.__test__.getSession(browserKey('retry'))!;
    chrome.tabs[operation].mockRejectedValueOnce(new Error('Chrome refused cleanup'));
    const result = await mod.__test__.handleCommand({
      id: 'failed-close', action: 'close-owned-tab', session: 'retry',
    });
    expect(result).toMatchObject({ ok: false, error: 'Chrome refused cleanup' });
    expect(mod.__test__.getSession(browserKey('retry'))).toMatchObject({ preferredTabId: session.preferredTabId });
    if (operation === 'ungroup') expect(chrome.tabs.remove).not.toHaveBeenCalled();
    const retry = await mod.__test__.handleCommand({
      id: 'retry-close', action: 'close-owned-tab', session: 'retry',
    });
    expect(retry).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(mod.__test__.getSession(browserKey('retry'))).toBeNull();
  });

  it('closes a one-shot adapter lease without parking its final tab', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('once'));
    const tabId = mod.__test__.getSession(adapterKey('once'))!.preferredTabId!;
    const result = await mod.__test__.handleCommand({
      id: 'close-adapter', action: 'close-owned-tab', session: 'once', surface: 'adapter',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(tabId, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('once'))).toBeNull();
  });

  it('rejects cleanup while another command is using the same session', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('busy'));
    const started = deferred<void>();
    const finish = deferred<void>();
    chrome.tabs.get.mockImplementationOnce(async (id: number) => {
      started.resolve();
      await finish.promise;
      return tabs.find(tab => tab.id === id)!;
    });
    const running = mod.__test__.handleCommand({ id: 'running', action: 'tabs', op: 'list', session: 'busy' });
    await started.promise;
    try {
      const close = await mod.__test__.handleCommand({
        id: 'busy-close', action: 'close-owned-tab', session: 'busy',
      });
      expect(close).toMatchObject({ ok: false, errorCode: 'session_busy' });
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect(mod.__test__.getSession(browserKey('busy'))).not.toBeNull();
    } finally {
      finish.resolve();
      await running;
    }
  });

  it('rejects commands arriving after owned-tab cleanup starts and unlocks after failure', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('closing'));
    const started = deferred<void>();
    const finish = deferred<void>();
    chrome.tabs.remove.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error('remove failed');
    });
    const closing = mod.__test__.handleCommand({ id: 'close', action: 'close-owned-tab', session: 'closing' });
    await started.promise;
    const owned = mod.__test__.getSession(browserKey('closing'))!;
    expect(() => mod.__test__.setSession(browserKey('new-borrower'), {
      windowId: owned.windowId, owned: false, preferredTabId: owned.preferredTabId,
    })).toThrow('This tab is closing');
    try {
      for (const action of ['tabs', 'bind', 'navigate', 'close-window', 'close-owned-tab'] as const) {
        const result = await mod.__test__.handleCommand({ id: action, action, session: 'closing', op: 'list', url: 'https://example.com' });
        expect(result).toMatchObject({ ok: false, errorCode: 'session_busy' });
      }
    } finally {
      finish.resolve();
      expect(await closing).toMatchObject({ ok: false, error: 'remove failed' });
    }
    expect(await mod.__test__.handleCommand({ id: 'retry', action: 'close-owned-tab', session: 'closing' }))
      .toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
  });

  it('preserves an owned tab when a different session is also bound to it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('owner'));
    const owned = mod.__test__.getSession(browserKey('owner'))!;
    mod.__test__.setSession(browserKey('borrower'), {
      windowId: owned.windowId, owned: false, preferredTabId: owned.preferredTabId,
    });
    expect(await mod.__test__.handleCommand({ id: 'close', action: 'close-owned-tab', session: 'owner' }))
      .toMatchObject({ ok: false, errorCode: 'session_busy' });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('borrower'))).not.toBeNull();
  });

  it('retains legacy owned leases without guessing which tab to close', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('legacy'), 1);
    const result = await mod.__test__.handleCommand({
      id: 'legacy-close', action: 'close-owned-tab', session: 'legacy',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'owned_tab_identity_missing' });
    expect(mod.__test__.getSession(browserKey('legacy'))).not.toBeNull();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('does not remove a bound user tab when owned-tab cleanup is requested', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const bound = await mod.__test__.handleCommand({ id: 'bind', action: 'bind', session: 'bound' });
    expect(bound.ok).toBe(true);
    const result = await mod.__test__.handleCommand({
      id: 'close-bound', action: 'close-owned-tab', session: 'bound',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'no-owned-tab' } });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.ungroup).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('releases the current owned tab lease when tabs close targets it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    const result = await mod.__test__.handleTabs(
      { id: 'close-current-lease', action: 'tabs', op: 'close', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({
      id: 'close-current-lease',
      ok: true,
      data: { closed: 'target-1' },
    }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank', active: true });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('reconciles an owned adapter container with no stored leases without closing it or grouping new tabs', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getAutomationWindowId()).toBeNull();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://after.example');

    expect(tabId).not.toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === 1)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('https://after.example');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
  });

  it('restores owned and borrowed leases from the registry', async () => {
    const { chrome } = createChromeMock();
    const deadline = Date.now() + 30_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
          [browserKey('default')]: {
            windowId: 2,
            owned: false,
            preferredTabId: 2,
            contextId: 'user-default',
            ownership: 'borrowed',
            lifecycle: 'pinned',
            windowRole: 'borrowed-user',
            idleDeadlineAt: 0,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      owned: true,
      ownership: 'owned',
      lifecycle: 'ephemeral',
      windowRole: 'automation',
      preferredTabId: 1,
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      owned: false,
      ownership: 'borrowed',
      lifecycle: 'pinned',
      windowRole: 'borrowed-user',
      preferredTabId: 2,
      idleTimer: null,
      idleDeadlineAt: 0,
    }));
    expect(chrome.alarms.create).toHaveBeenCalledWith(
      `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}`,
      expect.objectContaining({ when: expect.any(Number) }),
    );
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('honors the persisted remaining idle lifetime on reconcile instead of granting a fresh full timeout', async () => {
    const { chrome } = createChromeMock();
    const now = Date.now();
    // 5s left of a 30s adapter idle timeout when the service worker restarts.
    const deadline = now + 5_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: now,
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    const alarmName = `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}`;
    const createCalls = chrome.alarms.create.mock.calls.filter((c: unknown[]) => c[0] === alarmName);
    expect(createCalls.length).toBeGreaterThan(0);
    const scheduledWhen = (createCalls.at(-1)![1] as { when: number }).when;

    // The alarm must fire after the ~5s remaining, NOT after a fresh 30s timeout.
    // Without honoring `remaining`, the lease keeps getting a full 30s on every
    // SW restart and can dodge idle expiry indefinitely.
    expect(scheduledWhen).toBeLessThan(now + 15_000);
    expect(scheduledWhen).toBeGreaterThan(now + 1_000);
    expect(mod.__test__.getSession(adapterKey('twitter'))?.idleDeadlineAt).toBeLessThan(now + 15_000);
  });

  it('releases owned leases from the idle alarm path', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('alarm'));

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('alarm'))}` });

    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('alarm'))).toBeNull();
  });

  it('reuses the placeholder tab left by an idle release', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('first'))}` });

    expect(tabs[0].url).toBe('about:blank');
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    chrome.windows.create.mockClear();

    const reused = await mod.__test__.resolveTabId(undefined, adapterKey('next'), 'https://next.example');

    expect(reused).toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'https://next.example' });
  });

  it('deduplicates concurrent automation container creation', async () => {
    const { chrome } = createChromeMock();
    chrome.windows.get = vi.fn(async (windowId: number) => {
      if (windowId === 90 || windowId === 91) throw new Error(`stale window ${windowId}`);
      return { id: windowId, focused: false };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('stale-a'), { windowId: 90, owned: true, preferredTabId: null });
    mod.__test__.setSession(adapterKey('stale-b'), { windowId: 91, owned: true, preferredTabId: null });

    const [first, second] = await Promise.all([
      mod.__test__.handleTabs({ id: 'new-a', action: 'tabs', op: 'new', session: adapterKey('stale-a'), url: 'https://a.example' }, adapterKey('stale-a')),
      mod.__test__.handleTabs({ id: 'new-b', action: 'tabs', op: 'new', session: adapterKey('stale-b'), url: 'https://b.example' }, adapterKey('stale-b')),
    ]);

    expect(first).toEqual(expect.objectContaining({ ok: true }));
    expect(second).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
  });

  it('does not create a visible tab group for adapter automation windows', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(tabs[0].groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('keeps browser groups while adapter sessions stay ungrouped in separate owned windows', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    let nextWindowId = 20;
    let nextTabId = 200;
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }: any) => {
      const windowId = nextWindowId++;
      const tab: MockTab = {
        id: nextTabId++,
        windowId,
        url,
        title: url ?? 'blank',
        active: true,
        status: 'complete',
        groupId: -1,
      };
      tabs.push(tab);
      return { id: windowId, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const browserTabId = await mod.__test__.resolveTabId(undefined, browserKey('default'));
    const adapterTabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabs.find((tab) => tab.id === browserTabId)?.windowId).toBe(20);
    expect(tabs.find((tab) => tab.id === adapterTabId)?.windowId).toBe(21);
    expect(chrome.windows.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ focused: true }));
    expect(chrome.windows.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ focused: false }));
    expect(groups).toEqual([
      expect.objectContaining({ windowId: 20, title: 'OpenCLI Browser' }),
    ]);
    expect(tabs.find((tab) => tab.id === adapterTabId)?.groupId).toBe(-1);
  });

  it('lets adapters explicitly request a foreground automation window', async () => {
    const { chrome, tabs } = createChromeMock();
    let nextWindowId = 30;
    let nextTabId = 300;
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }: any) => {
      const windowId = nextWindowId++;
      tabs.push({
        id: nextTabId++,
        windowId,
        url,
        title: url ?? 'blank',
        active: true,
        status: 'complete',
        groupId: -1,
      });
      return { id: windowId, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleCommand({
      id: 'new-foreground',
      action: 'tabs',
      op: 'new',
      session: 'twitter',
      surface: 'adapter',
      url: 'https://x.com',
      windowMode: 'foreground',
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: true }));
  });

  it('creates additional adapter lease tabs in the owned window without grouping them', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));
    const secondTabId = await mod.__test__.resolveTabId(undefined, adapterKey('second'));

    expect(secondTabId).toBe(10);
    expect(tabs.find((tab) => tab.id === 10)?.windowId).toBe(1);
    expect(tabs.find((tab) => tab.id === 10)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
  });

  it('reuses a persisted adapter window after worker restart without recreating an adapter group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: null },
          automation: { windowId: 1, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === tabId)?.windowId).toBe(1);
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
  });

  it('reuses a restored adapter preferred tab when no adapter group exists after worker restart', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1, groupId: 99 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs[0].groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('ignores legacy OpenCLI Adapter groups when choosing an adapter container', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({
      id: 77,
      windowId: 7,
      url: 'about:blank',
      title: 'blank',
      active: true,
      status: 'complete',
      groupId: 99,
    });
    groups.push({
      id: 99,
      windowId: 7,
      title: 'OpenCLI Adapter',
      color: 'orange',
      collapsed: true,
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).not.toBe(77);
    expect(mod.__test__.getAutomationWindowId(adapterKey('twitter'))).not.toBe(7);
    expect(tabs.find((tab) => tab.id === 77)?.groupId).toBe(99);
    expect(groups).toHaveLength(1);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('does not reuse a user http tab from an adapter-owned window without an owned lease signal', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1, groupId: 99 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://after.example');

    expect(tabId).not.toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('https://after.example');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
  });

  it('does not group borrowed user tabs for bound sessions', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleBind(
      { id: 'bind', action: 'bind', session: browserKey('default') },
      browserKey('default'),
    );

    expect(result.ok).toBe(true);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('keeps adapter:notebooklm inside its owned automation lease instead of rebinding to a user tab', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://notebooklm.google.com/';
    tabs[0].title = 'NotebookLM Home';
    tabs[1].url = 'https://notebooklm.google.com/notebook/nb-live';
    tabs[1].title = 'Live Notebook';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      windowId: 1,
    }));
  });

  it('moves drifted legacy tab back to its automation container instead of creating a new one', async () => {
    const { chrome, tabs } = createChromeMock();
    // Tab 1 belongs to automation container 1 but drifted to window 2
    tabs[0].windowId = 2;
    tabs[0].url = 'https://twitter.com/home';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const tabId = await mod.__test__.resolveTabId(1, adapterKey('twitter'));

    // Should have moved tab 1 back to window 1 and reused it
    expect(chrome.tabs.move).toHaveBeenCalledWith(1, { windowId: 1, index: -1 });
    expect(tabId).toBe(1);
  });

  it('falls through to re-resolve when drifted tab move fails', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].windowId = 2;
    tabs[0].url = 'https://twitter.com/home';
    // Make move fail
    chrome.tabs.move = vi.fn(async () => { throw new Error('Cannot move tab'); });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    // Should still resolve (by finding/creating a tab in the correct window)
    const tabId = await mod.__test__.resolveTabId(1, adapterKey('twitter'));
    expect(typeof tabId).toBe('number');
  });

  it('does not fall back from an owned session to a user http tab in the same window', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 3 });

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).not.toBe(1);
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === 1)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('about:blank');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
  });

  it('idle timeout releases the automation lease for adapter:notebooklm', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://notebooklm.google.com/';
    tabs[0].title = 'NotebookLM Home';
    tabs[0].active = true;

    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    mod.__test__.resetWindowIdleTimer(adapterKey('twitter'));
    await vi.advanceTimersByTimeAsync(30001);

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('keeps persistent adapter site sessions alive across adapter idle timeout', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://chatgpt.com/';
    tabs[0].title = 'ChatGPT';
    tabs[0].active = true;

    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const firstNavigation = mod.__test__.handleCommand({
      id: 'persistent-nav-1',
      action: 'navigate',
      session: 'chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
      url: 'https://chatgpt.com/',
    });
    await vi.advanceTimersByTimeAsync(1000);
    const first = await firstNavigation;
    expect(first.ok, first.error).toBe(true);
    const page = first.page;

    const session = mod.__test__.getSession(adapterKey('chatgpt'));
    expect(session).toEqual(expect.objectContaining({
      lifecycle: 'persistent',
      surface: 'adapter',
      session: 'chatgpt',
    }));
    expect(mod.__test__.getIdleTimeout(adapterKey('chatgpt'))).toBe(-1);

    await vi.advanceTimersByTimeAsync(60001);
    expect(mod.__test__.getSession(adapterKey('chatgpt'))).not.toBeNull();

    const second = await mod.__test__.handleCommand({
      id: 'persistent-nav-2',
      action: 'navigate',
      session: 'chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
      url: 'https://chatgpt.com/',
    });
    expect(second.ok).toBe(true);
    expect(second.page).toBe(page);
    expect(mod.__test__.getSession(adapterKey('chatgpt'))).not.toBeNull();
  });

  it('uses 10-minute timeout for browser:* sessions', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    // After 30s (adapter timeout), session should still be alive
    await vi.advanceTimersByTimeAsync(30001);
    expect(mod.__test__.getSession(browserKey('default'))).not.toBeNull();

    // After 10 min total, session should be cleaned up
    await vi.advanceTimersByTimeAsync(600000 - 30001);
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('clears session overrides on idle expiry', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    // Set a custom timeout override
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 120_000 });
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(120_000);

    // Trigger idle timer with the custom timeout
    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    await vi.advanceTimersByTimeAsync(120001);

    // Override should be cleaned up
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    // Should fall back to default interactive timeout
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);
  });

  it('clears session overrides on explicit close', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 300_000 });

    const result = await mod.__test__.handleCommand({
      id: 'close-1',
      action: 'close-window',
      session: 'default',
      surface: 'browser',
    });

    expect(result.ok).toBe(true);
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
  });

  it('applies idleTimeout from command to session override', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    // Default for browser:* is 10 min
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);

    // Send a benign command with custom idleTimeout (in seconds)
    await mod.__test__.handleCommand({
      id: 'custom-1',
      action: 'cookies',
      session: 'default',
      surface: 'browser',
      domain: 'example.com',
      idleTimeout: 120,
    });

    // Override should now be 120s = 120000ms
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(120_000);
  });

  it('clears session overrides when user manually closes the automation container', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    // Set up a session with window ID 42 and a custom timeout override
    mod.__test__.setAutomationWindowId(browserKey('default'), 42);
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 180_000 });
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(180_000);

    // Simulate user closing the window — invoke the onRemoved listener
    const onRemovedListener = chrome.windows.onRemoved.addListener.mock.calls[0][0];
    await onRemovedListener(42);

    // Session and override should both be cleaned up
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
    // Should fall back to default interactive timeout
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);
  });


  it('bind does not reach into background windows when the current window has no match', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[1].url = 'chrome://extensions';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const result = await mod.__test__.handleBind({
      id: 'bind-current-window-only',
      action: 'bind',
      session: browserKey('default'),
    }, browserKey('default'));

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_not_found',
      error: expect.stringContaining('current window'),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('bind attaches the current tab to the named browser session', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const bound = await mod.__test__.handleBind({
      id: 'bind-good',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));

    expect(bound).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ session: 'default', url: 'https://user.example' }),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      windowId: 2,
      owned: false,
      preferredTabId: 2,
      idleTimer: null,
      idleDeadlineAt: 0,
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('rebind releases an owned browser lease before binding the current user tab', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    const result = await mod.__test__.handleBind({
      id: 'bind-overwrite',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ session: 'default', url: 'https://user.example' }),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      windowId: 2,
      owned: false,
      kind: 'bound',
    }));
  });

  it('keeps borrowed bound sessions alive without closing the user window on idle', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(-1);
    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).not.toBeNull();
  });

  it('explicit close on a borrowed bound session detaches without touching tabs or windows', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-close',
      action: 'close-window',
      session: 'default',
      surface: 'browser',
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('cleans borrowed sessions when the bound tab is closed', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const onRemovedListener = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    await onRemovedListener(2);

    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('fails closed when a borrowed bound tab is gone instead of creating an automation lease', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 999 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-exec-gone',
      action: 'exec',
      session: 'default',
      surface: 'browser',
      code: 'document.title',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_gone',
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('fails closed when a borrowed bound tab is no longer debuggable', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[1].url = 'chrome://settings';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-exec-undebuggable',
      action: 'exec',
      session: 'default',
      surface: 'browser',
      code: 'document.title',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_not_debuggable',
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('allows navigation but blocks tab mutation on borrowed sessions', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
    }));

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const nav = await mod.__test__.handleCommand({
      id: 'bound-nav',
      action: 'navigate',
      session: 'default',
      surface: 'browser',
      url: 'https://other.example',
    });
    const tabNew = await mod.__test__.handleCommand({
      id: 'bound-tab-new',
      action: 'tabs',
      session: 'default',
      surface: 'browser',
      op: 'new',
      url: 'https://other.example',
    });

    expect(nav).toEqual(expect.objectContaining({ ok: true }));
    expect(tabNew).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_mutation_blocked',
    }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(2, expect.objectContaining({ url: 'https://other.example' }));
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  const REGISTRY_KEY = 'opencli_target_lease_registry_v2';

  // Gate the registry read (in storage.session) so the startup recovery
  // chain (workerReady) stays pending on demand. Every other storage read
  // (context id) resolves normally. `readDirect` bypasses the gate so a test
  // can inspect stored state without blocking on (or releasing) it.
  function gateRegistryRead(chrome: any) {
    const gate = deferred<void>();
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = vi.fn(async (key: string) => {
      if (key === REGISTRY_KEY) await gate.promise;
      return originalGet(key);
    });
    return {
      gate,
      readDirect: async (key: string) => (await originalGet(key))[key],
    };
  }

  it('does not wipe the persisted registry when a lease idle alarm fires before recovery', async () => {
    const { chrome, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    groups.push({ id: 200, windowId: 5, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: 1, groupId: null },
        },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });
    const { gate, readDirect } = gateRegistryRead(chrome);

    const mod = await import('./background');

    // Wake the worker via the idle alarm before recovery has restored state.
    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    const alarmDone = onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}` });

    // Drain runnable tasks while recovery stays gated. A pre-fix worker would
    // have persisted its empty snapshot by now, wiping the registry; the gated
    // worker must leave storage untouched.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const midFlight = await readDirect(REGISTRY_KEY);
    expect(midFlight.ownedContainers.interactive.groupIds).toContain(200);
    expect(midFlight.leases[adapterKey('twitter')]).toBeDefined();

    gate.resolve();
    await alarmDone;

    const finalRegistry = await readDirect(REGISTRY_KEY);
    // Group ids are recovered from the browser-session ownership ledger.
    expect(finalRegistry.ownedContainers.interactive.groupId).toBeUndefined();
    expect(mod.__test__.getInteractiveContainer().groupId).toBe(200);
    // The lease was released down the proper owned-placeholder path, not wiped.
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('does not wipe the persisted registry when tabs.onRemoved fires before recovery', async () => {
    const { chrome, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    groups.push({ id: 200, windowId: 5, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: 1, groupId: null },
        },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });
    const { gate, readDirect } = gateRegistryRead(chrome);

    const mod = await import('./background');

    // Wake the worker via an unrelated tab-close before recovery.
    const onRemovedListener = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    const removedDone = onRemovedListener(999);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const midFlight = await readDirect(REGISTRY_KEY);
    expect(midFlight.ownedContainers.interactive.groupIds).toContain(200);
    expect(midFlight.leases[adapterKey('twitter')]).toBeDefined();

    gate.resolve();
    await removedDone;

    const finalRegistry = await readDirect(REGISTRY_KEY);
    // Group ids are recovered from the browser-session ownership ledger.
    expect(finalRegistry.ownedContainers.interactive.groupId).toBeUndefined();
    expect(mod.__test__.getInteractiveContainer().groupId).toBe(200);
    // The unrelated lease survived the unrelated tab-close.
    expect(finalRegistry.leases[adapterKey('twitter')]).toBeDefined();
  });

  it('adopts an untitled orphan group through the session ledger instead of creating a new one', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 50, windowId: 5, url: 'about:blank', title: 'blank', active: true, status: 'complete', groupId: 200 });
    groups.push({ id: 200, windowId: 5, title: '', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The orphan was adopted and titled — no second "OpenCLI Browser" spawned.
    expect(groups).toHaveLength(1);
    expect(groups[0].title).toBe('OpenCLI Browser');
    const createGroupCalls = chrome.tabs.group.mock.calls.filter((call: any[]) => call[0]?.createProperties);
    expect(createGroupCalls).toHaveLength(0);
    const container = mod.__test__.getInteractiveContainer();
    expect(container.groupId).toBe(200);
    expect(container.groupIds).toContain(200);
  });

  it('prunes a vanished group id from the session ledger on convergence', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [300] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.windows.create).not.toHaveBeenCalled();
    const createGroupCalls = chrome.tabs.group.mock.calls.filter((call: any[]) => call[0]?.createProperties);
    expect(createGroupCalls).toHaveLength(0);
    expect(mod.__test__.getInteractiveContainer().groupIds).not.toContain(300);
    // The pruned id is gone from the persisted session registry too.
    const finalRegistry = (await chrome.storage.session.get(REGISTRY_KEY) as any)[REGISTRY_KEY];
    expect(finalRegistry.ownedContainers.interactive.groupIds).toEqual([]);
  });

  it('ignores legacy groupIds persisted in the local registry so a recycled id cannot hijack a user group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    // A user-created group from THIS browser session whose id happens to match
    // a ledger entry a previous OpenCLI version persisted across restarts.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Vacation', color: 'blue', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: null, groupIds: [400] },
          automation: { windowId: null, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user group is untouched: no retitle, no merge, no group mutation.
    expect(groups.find((group) => group.id === 400)?.title).toBe('Vacation');
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(400);
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    // And the stale id never entered the in-memory ledger.
    expect(mod.__test__.getInteractiveContainer().groupIds).not.toContain(400);
  });

  it('ignores a legacy interactive groupId persisted in the local registry so a recycled id cannot hijack a user group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    // Same hazard as the plural groupIds ledger, through the singular cached
    // pointer: group ids are browser-session scoped, so a groupId persisted by
    // a previous browser session can collide with a user-created group here.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Vacation', color: 'blue', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: 400 },
          automation: { windowId: null, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user group is untouched: no retitle, no merge, no group mutation.
    expect(groups.find((group) => group.id === 400)?.title).toBe('Vacation');
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(400);
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    // And the stale pointer was never adopted into memory.
    expect(mod.__test__.getInteractiveContainer().groupId).toBeNull();
  });

  it('ignores legacy container windowIds persisted in the local registry so recycled ids cannot claim user windows', async () => {
    const { chrome, tabs } = createChromeMock();
    // Window 7 belongs to the user in THIS browser session; a registry left in
    // storage.local by a previous browser session claims it as both OpenCLI
    // containers (window ids are browser-session scoped, just like group ids).
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7 },
          automation: { windowId: 7 },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user window was never claimed as an owned container.
    expect(mod.__test__.getInteractiveContainer().windowId).not.toBe(7);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();

    // The next adapter lease opens its own container window instead of
    // dropping automation tabs into the user's window 7.
    const leaseTabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://work.example');
    expect(chrome.windows.create).toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === leaseTabId)?.windowId).not.toBe(7);
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(-1);
  });

  it('ignores a legacy lease persisted in the local registry so a recycled tab id cannot capture a user tab', async () => {
    const { chrome, tabs } = createChromeMock();
    // Tab 70 is the user's page in THIS browser session; a stale lease from a
    // previous browser session points at the same (recycled) tab id.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null },
          automation: { windowId: null },
        },
        leases: {
          [browserKey('work')]: {
            session: 'work',
            surface: 'browser',
            kind: 'owned',
            windowId: 7,
            owned: true,
            preferredTabId: 70,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'persistent',
            windowRole: 'interactive',
            idleDeadlineAt: Date.now() + 600_000,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The stale lease was not resurrected onto the user's tab, and the tab was
    // never grouped, navigated, or closed.
    expect(mod.__test__.getSession(browserKey('work'))).toBeNull();
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === 70)?.url).toBe('https://vacation.example');
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('removes the legacy storage.local registry key on startup reconcile', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: 7 }, automation: { windowId: 1 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.storage.local.remove).toHaveBeenCalledWith(REGISTRY_KEY);
    const leftover = (await chrome.storage.local.get(REGISTRY_KEY) as any)[REGISTRY_KEY];
    expect(leftover).toBeUndefined();
  });

  it('routes native runtime.reload without mutating tabs and blocks subsequent commands until reconnect', async () => {
    const { chrome } = createChromeMock();
    const reload = vi.fn();
    Object.assign(chrome.runtime, { reload });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleCommand({
      id: 'reload',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });

    expect(result).toMatchObject({ ok: true, data: { reloading: true } });
    expect(reload).not.toHaveBeenCalled();

    const blocked = await mod.__test__.handleCommand({ id: 'next', action: 'tabs', op: 'list' });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'extension_reload_busy' });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it('reuses an existing normal window with inactive tabs and no tab groups when tabPlacement is existing-window', async () => {
    const { chrome, tabs } = createChromeMock();
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: true, state: 'normal' }]),
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const created = await mod.__test__.handleCommand({
      id: 'bg-new-1',
      action: 'tabs',
      op: 'new',
      session: 'bg-existing',
      url: 'https://example.com/a',
      windowMode: 'background',
      tabPlacement: 'existing-window',
    });

    expect(created.ok).toBe(true);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({
      windowId: 1,
      url: 'https://example.com/a',
      active: false,
    }));

    const second = await mod.__test__.handleCommand({
      id: 'bg-new-2',
      action: 'tabs',
      op: 'new',
      session: 'bg-existing',
      url: 'https://example.com/b',
      windowMode: 'background',
      tabPlacement: 'existing-window',
    });
    expect(second.ok).toBe(true);
    expect(chrome.tabs.group).not.toHaveBeenCalled();

    // Selecting tab 0 updates logical target without activating the Chrome tab
    chrome.tabs.update.mockClear();
    const selected = await mod.__test__.handleCommand({
      id: 'bg-select',
      action: 'tabs',
      op: 'select',
      session: 'bg-existing',
      index: 0,
      tabPlacement: 'existing-window',
    });
    expect(selected.ok).toBe(true);
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    // Closing the lease removes only its owned tabs and never touches user tab 1
    const closed = await mod.__test__.handleCommand({
      id: 'bg-close',
      action: 'close-owned-tab',
      session: 'bg-existing',
      tabPlacement: 'existing-window',
    });
    expect(closed).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(1);
  });

  it('adopts an existing idle matching-prefix tab on navigate, sweeps all redundant idle tabs across domains down to 1 tab, and keeps 1 working tab on lease release', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 10, windowId: 1, url: 'https://qn.taobao.com/home.htm/material-center/mine-material/sucai-tu?from=sucaitu', title: '素材中心', active: true, status: 'complete', groupId: -1 },
      { id: 11, windowId: 1, url: 'https://inventorymanage.taobao.com/qn/inventory/editInventory?itemId=1', title: '库存管理', active: false, status: 'complete', groupId: -1 },
      { id: 12, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all?current=1&pageSize=100', title: 'SellManage', active: false, status: 'complete', groupId: -1 },
      { id: 13, windowId: 1, url: 'https://market.m.taobao.com/app/crs-qn/sucai-selector-ng/index', title: '图片选择器', active: false, status: 'complete', groupId: -1 },
      { id: 14, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=2', title: '淘宝网 - 商品发布', active: false, status: 'complete', groupId: -1 },
    );
    const windowUpdate = vi.fn(async () => ({}));
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
      update: windowUpdate,
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const nav = await mod.__test__.handleCommand({
      id: 'adopt-nav-1',
      action: 'navigate',
      surface: 'adapter',
      session: 'qn-sell-manage-deep-toys',
      url: 'https://qn.taobao.com/home.htm/SellManage/all?current=1&pageSize=100',
      windowMode: 'background',
      tabPlacement: 'existing-window',
    });

    expect(nav).toMatchObject({ ok: true });
    // Adopted exact-match tab 12, swept all 4 redundant idle tabs (10, 11, 13, 14), created 0 tabs, never stole focus
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(windowUpdate).not.toHaveBeenCalled();
    expect(tabs.map(t => t.id)).toEqual([12]);

    // Releasing the lease (close-window) keeps the single working tab 12 warm in the window
    chrome.tabs.remove.mockClear();
    const released = await mod.__test__.handleCommand({
      id: 'adopt-release-1',
      action: 'close-window',
      surface: 'adapter',
      session: 'qn-sell-manage-deep-toys',
      tabPlacement: 'existing-window',
    });
    expect(released).toMatchObject({ ok: true });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(tabs.map(t => t.id)).toEqual([12]);
  });

  it('reuses any idle tab across domains without opening a second tab in dedicated existing-window profiles', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 20, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=99', title: '淘宝网 - 商品发布', active: true, status: 'complete', groupId: -1 },
    );
    const windowUpdate = vi.fn(async () => ({}));
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
      update: windowUpdate,
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const nav = await mod.__test__.handleCommand({
      id: 'cross-domain-reuse-nav',
      action: 'navigate',
      surface: 'adapter',
      session: 'site:qn:product',
      url: 'https://qn.taobao.com/home.htm/SellManage/all?current=1&pageSize=100',
      windowMode: 'background',
      tabPlacement: 'existing-window',
    });

    expect(nav).toMatchObject({ ok: true });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(windowUpdate).not.toHaveBeenCalled();
    expect(tabs.map(t => t.id)).toEqual([20]);
    expect(tabs[0].url).toBe('https://qn.taobao.com/home.htm/SellManage/all?current=1&pageSize=100');
  });

  it('actually removes an extra tab on explicit tabs close in existing-window mode instead of preserving via releaseLease', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 30, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'SellManage', active: true, status: 'complete', groupId: -1 },
    );
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const created = await mod.__test__.handleCommand({
      id: 'explicit-new',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:taobao',
      url: 'https://market.m.taobao.com/app/crs-qn/sucai-selector-ng/index',
      tabPlacement: 'existing-window',
    });
    expect(created.ok).toBe(true);
    expect(tabs.length).toBe(2);

    const closed = await mod.__test__.handleCommand({
      id: 'explicit-close',
      action: 'tabs',
      op: 'close',
      surface: 'adapter',
      session: 'site:taobao',
      page: created.page,
      tabPlacement: 'existing-window',
    });
    expect(closed.ok).toBe(true);
    expect(tabs.map(t => t.id)).toEqual([30]);
  });

  it('serializes concurrent releaseLease and tabs:new without closing active peer tabs, unrelated window tabs, or the last tab in the window', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 100, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'idle-1', active: true, status: 'complete', groupId: -1 },
      { id: 101, windowId: 1, url: 'https://example.com/extra-idle', title: 'idle-extra', active: false, status: 'complete', groupId: -1 },
    );
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    const removeGate = deferred<void>();
    const events: string[] = [];
    let gatedRemoveTabId: number | null = null;
    let releaseEnteredClose = false;
    chrome.tabs.remove = vi.fn(async (id: number) => {
      events.push(`remove:start:${id}`);
      if (id === gatedRemoveTabId && !releaseEnteredClose) {
        releaseEnteredClose = true;
        await removeGate.promise;
      }
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
      events.push(`remove:end:${id}`);
    });
    const origCreate = chrome.tabs.create;
    chrome.tabs.create = vi.fn(async (props: { windowId?: number; url?: string; active?: boolean }) => {
      events.push(`create:${props.url}`);
      return origCreate(props);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const peerKey = adapterKey('site:qn:product');
    const releasingKey = adapterKey('site:qn:order');

    // Establish peer session and start an in-flight command so its tab is actively busy.
    const navA = await mod.__test__.handleCommand({
      id: 'peer-adopt',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:qn:product',
      url: 'https://qn.taobao.com/home.htm/product-live',
      tabPlacement: 'existing-window',
    });
    expect(navA.ok).toBe(true);
    const peerTabId = mod.__test__.getSession(peerKey)!.preferredTabId!;

    const execGate = deferred<unknown>();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') {
        await execGate.promise;
        return { result: { value: 'ok' } };
      }
      return {};
    });

    const activePeerCommand = mod.__test__.handleCommand({
      id: 'peer-busy-eval',
      action: 'exec',
      surface: 'adapter',
      session: 'site:qn:product',
      code: '1 + 1',
      tabPlacement: 'existing-window',
    });

    // Establish releasing session owning two tabs (extra + preferred) so release
    // cleans up only its own extra owned tab without sweeping unrelated window tabs.
    const releasingExtra = await mod.__test__.handleCommand({
      id: 'releasing-extra',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:qn:order',
      url: 'https://qn.taobao.com/home.htm/order-extra',
      tabPlacement: 'existing-window',
    });
    expect(releasingExtra.ok).toBe(true);
    const releasingExtraTabId = mod.__test__.getSession(releasingKey)!.preferredTabId!;

    const releasingCreate = await mod.__test__.handleCommand({
      id: 'releasing-new',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:qn:order',
      url: 'https://qn.taobao.com/home.htm/order-live',
      tabPlacement: 'existing-window',
    });
    expect(releasingCreate.ok).toBe(true);
    const releasingTabId = mod.__test__.getSession(releasingKey)!.preferredTabId!;
    gatedRemoveTabId = releasingExtraTabId;

    events.length = 0;
    // Concurrently trigger releaseLease on session B and tabs:new on session C.
    const releasePromise = mod.__test__.releaseLease(releasingKey, 'concurrent-test');
    const concurrentNewPromise = mod.__test__.handleCommand({
      id: 'concurrent-new',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:qn:third',
      url: 'https://qn.taobao.com/home.htm/third-live',
      tabPlacement: 'existing-window',
    });

    // Wait a tick so releaseLease enters removal on its own extra tab and pauses on removeGate.
    await new Promise(resolve => setTimeout(resolve, 10));
    // tabs:new must be queued behind releaseLease via withLeaseMutation (not interleaved).
    expect(events).not.toContain('create:https://qn.taobao.com/home.htm/third-live');

    // Unblock extra-tab removal and active peer command.
    removeGate.resolve();
    const [, concurrentNewRes] = await Promise.all([releasePromise, concurrentNewPromise]);
    execGate.resolve(undefined);
    await activePeerCommand;

    expect(concurrentNewRes.ok).toBe(true);
    const thirdTabId = mod.__test__.getSession(adapterKey('site:qn:third'))!.preferredTabId!;
    // Active peer tab, releasing session's kept warm tab, newly created third session tab,
    // and unrelated window tabs (100, 101) survive release, while releasingKey's own extra tab is closed.
    expect(tabs.some(t => t.id === peerTabId)).toBe(true);
    expect(tabs.some(t => t.id === releasingTabId)).toBe(true);
    expect(tabs.some(t => t.id === thirdTabId)).toBe(true);
    expect(tabs.some(t => t.id === 100)).toBe(true);
    expect(tabs.some(t => t.id === 101)).toBe(true);
    expect(tabs.some(t => t.id === releasingExtraTabId)).toBe(false);
    expect(events.indexOf(`remove:end:${releasingExtraTabId}`)).toBeLessThan(events.indexOf('create:https://qn.taobao.com/home.htm/third-live'));

    // Direct concurrency guard on closeTabQuietly: if sibling disappears mid-attach,
    // never call chrome.tabs.remove on the last surviving tab.
    tabs.splice(
      0,
      tabs.length,
      { id: 90, windowId: 1, url: 'https://example.com/a', title: 'a', active: true, status: 'complete', groupId: -1 },
      { id: 91, windowId: 1, url: 'https://example.com/b', title: 'b', active: false, status: 'complete', groupId: -1 },
    );
    chrome.tabs.remove.mockClear();
    chrome.debugger.detach = vi.fn(async () => {});
    chrome.debugger.attach = vi.fn(async () => {
      // Simulate concurrent close removing tab 90 while attach is in flight.
      const idx = tabs.findIndex(t => t.id === 90);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    await mod.__test__.closeTabQuietly(91);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(tabs.map(t => t.id)).toEqual([91]);
  });

  it('never adopts or sweeps pinned tabs in existing-window mode', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 10, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'Pinned Exact', active: true, status: 'complete', groupId: -1, pinned: true },
      { id: 11, windowId: 1, url: 'https://example.com/pinned-doc', title: 'Pinned Doc', active: false, status: 'complete', groupId: -1, pinned: true },
      { id: 12, windowId: 1, url: 'https://example.com/idle-1', title: 'Idle 1', active: false, status: 'complete', groupId: -1, pinned: false },
      { id: 13, windowId: 1, url: 'https://example.com/idle-2', title: 'Idle 2', active: false, status: 'complete', groupId: -1, pinned: false },
    );
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const nav = await mod.__test__.handleCommand({
      id: 'pinned-protect-nav',
      action: 'navigate',
      surface: 'adapter',
      session: 'site:qn:product',
      url: 'https://qn.taobao.com/home.htm/SellManage/all',
      windowMode: 'background',
      tabPlacement: 'existing-window',
    });

    expect(nav.ok).toBe(true);
    // Must not adopt pinned tab 10 despite exact URL match; adopts unpinned tab 12 instead.
    expect(mod.__test__.getSession(adapterKey('site:qn:product'))?.preferredTabId).toBe(12);
    // Pinned tabs 10 and 11 are untouched; extra unpinned idle tab 13 is swept.
    expect(tabs.map(t => t.id)).toEqual([10, 11, 12]);
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(10);
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(11);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(13);

    // When only pinned tabs remain in the window, adopting returns null and creates a new inactive tab.
    tabs.splice(
      0,
      tabs.length,
      { id: 20, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'Only Pinned', active: true, status: 'complete', groupId: -1, pinned: true },
    );
    chrome.tabs.create.mockClear();
    chrome.tabs.remove.mockClear();
    const onlyPinnedKey = adapterKey('site:qn:only-pinned');
    mod.__test__.sessionOverrides.set(onlyPinnedKey, { tabPlacement: 'existing-window' });
    const createdLease = await mod.__test__.createOwnedTabLease(onlyPinnedKey, undefined);
    expect(chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId: 1, active: false }));
    expect(createdLease.tabId).not.toBe(20);
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(20);
  });

  it('falls back to about:blank on tabs:close for the last tab without removing or focusing, enforces ownership, and preserves multi-tab sessions on tabs.onRemoved', async () => {
    const { chrome, tabs } = createChromeMock();
    const onRemovedListeners: Array<(tabId: number) => void> = [];
    chrome.tabs.onRemoved = {
      addListener: vi.fn((fn: (tabId: number) => void) => { onRemovedListeners.push(fn); }),
      removeListener: vi.fn((fn: (tabId: number) => void) => {
        const idx = onRemovedListeners.indexOf(fn);
        if (idx >= 0) onRemovedListeners.splice(idx, 1);
      }),
    };
    const windowUpdate = vi.fn(async () => ({}));
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
      update: windowUpdate,
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
      for (const listener of [...onRemovedListeners]) {
        await listener(id);
      }
    });
    tabs.splice(
      0,
      tabs.length,
      { id: 40, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'SellManage', active: true, status: 'complete', groupId: -1 },
    );
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const sessionKey = adapterKey('site:qn:close-test');

    // Adopt the sole tab in the window.
    const nav = await mod.__test__.handleCommand({
      id: 'sole-nav',
      action: 'navigate',
      surface: 'adapter',
      session: 'site:qn:close-test',
      url: 'https://qn.taobao.com/home.htm/SellManage/all',
      tabPlacement: 'existing-window',
    });
    expect(nav.ok).toBe(true);
    expect(mod.__test__.getSession(sessionKey)?.preferredTabId).toBe(40);

    // Add an unowned sibling tab in the same window and verify tabs:close rejects closing it by page id.
    tabs.push({ id: 41, windowId: 1, url: 'https://user.example/foreign', title: 'Foreign', active: false, status: 'complete', groupId: -1 });
    const rejectedClose = await mod.__test__.handleCommand({
      id: 'close-unowned-page',
      action: 'tabs',
      op: 'close',
      surface: 'adapter',
      session: 'site:qn:close-test',
      page: 'target-41',
      tabPlacement: 'existing-window',
    });
    expect(rejectedClose).toMatchObject({ ok: false, error: 'Page is not in the automation container' });
    expect(tabs.some(t => t.id === 41)).toBe(true);

    // Open a second owned tab (becomes preferredTabId), then close that preferred tab.
    // Even though chrome.tabs.remove synchronously fires chrome.tabs.onRemoved,
    // preferredTabId must switch to tab 40 first so the session is NOT wiped.
    const secondTab = await mod.__test__.handleCommand({
      id: 'multi-new-2',
      action: 'tabs',
      op: 'new',
      surface: 'adapter',
      session: 'site:qn:close-test',
      url: 'https://qn.taobao.com/home.htm/second',
      tabPlacement: 'existing-window',
    });
    expect(secondTab.ok).toBe(true);
    const secondTabId = mod.__test__.getSession(sessionKey)!.preferredTabId!;
    expect(secondTabId).not.toBe(40);

    const closeSecond = await mod.__test__.handleCommand({
      id: 'multi-close-preferred',
      action: 'tabs',
      op: 'close',
      surface: 'adapter',
      session: 'site:qn:close-test',
      page: secondTab.page,
      tabPlacement: 'existing-window',
    });
    expect(closeSecond.ok).toBe(true);
    const survivingSession = mod.__test__.getSession(sessionKey);
    expect(survivingSession).not.toBeNull();
    expect(survivingSession?.preferredTabId).toBe(40);
    expect(survivingSession?.ownedTabIds).toEqual([40]);

    // Remove the unowned tab so tab 40 is once again the last surviving tab in the window.
    tabs.splice(tabs.findIndex(t => t.id === 41), 1);
    chrome.tabs.remove.mockClear();
    chrome.tabs.update.mockClear();

    const closeLast = await mod.__test__.handleCommand({
      id: 'close-last-tab',
      action: 'tabs',
      op: 'close',
      surface: 'adapter',
      session: 'site:qn:close-test',
      page: 'target-40',
      tabPlacement: 'existing-window',
    });
    expect(closeLast.ok).toBe(true);
    // Must fall back to about:blank with active: false, never call tabs.remove, never steal focus, and clear lease.
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(40, { url: 'about:blank', active: false });
    expect(windowUpdate).not.toHaveBeenCalled();
    expect(tabs.map(t => ({ id: t.id, url: t.url }))).toEqual([{ id: 40, url: 'about:blank' }]);
    expect(mod.__test__.getSession(sessionKey)).toBeNull();
  });

  it('adopts an idle debuggable tab when createOwnedTabLease is called with empty initialUrl in existing-window mode', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 50, windowId: 1, url: 'chrome://settings', title: 'Settings', active: false, status: 'complete', groupId: -1 },
      { id: 51, windowId: 1, url: 'https://pinned.example/home', title: 'Pinned', active: false, status: 'complete', groupId: -1, pinned: true },
      { id: 52, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'Idle Debuggable', active: true, status: 'complete', groupId: -1 },
      { id: 53, windowId: 1, url: 'https://example.com/extra-idle', title: 'Extra Idle', active: false, status: 'complete', groupId: -1 },
    );
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const key = adapterKey('site:qn:empty-url');
    mod.__test__.sessionOverrides.set(key, { tabPlacement: 'existing-window' });

    const resolved = await mod.__test__.createOwnedTabLease(key, undefined);
    expect(resolved.tabId).toBe(52);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(key)).toMatchObject({
      preferredTabId: 52,
      ownedTabIds: [52],
      tabPlacement: 'existing-window',
    });
    // Pinned tab 51 and adopted tab 52 survive; extra idle tab 53 and chrome:// tab 50 handling respects protections.
    expect(tabs.some(t => t.id === 51)).toBe(true);
    expect(tabs.some(t => t.id === 52)).toBe(true);
    expect(tabs.some(t => t.id === 53)).toBe(false);
  });

  it('keeps CDP attached across async beforeunload dialogs in closeExistingWindowTab and closeTabQuietly, detaching only after settle or on failure', async () => {
    const { chrome, tabs } = createChromeMock();
    const dialogListeners: Array<(source: { tabId?: number }, method: string, params: unknown) => Promise<void> | void> = [];
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    const removedListeners: Array<(tabId: number) => void> = [];

    chrome.debugger.onEvent = {
      addListener: vi.fn((fn) => { dialogListeners.push(fn); }),
    };
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    chrome.tabs.onRemoved = {
      addListener: vi.fn((fn) => { removedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = removedListeners.indexOf(fn);
        if (idx >= 0) removedListeners.splice(idx, 1);
      }),
    };

    const order: string[] = [];
    const attachedSet = new Set<number>();
    chrome.debugger.attach = vi.fn(async (target: { tabId?: number }) => {
      if (target.tabId !== undefined) attachedSet.add(target.tabId);
      order.push(`attach:${target.tabId}`);
    });
    chrome.debugger.detach = vi.fn(async (target: { tabId?: number }) => {
      // Ignore ensureAttached's pre-attach stale-session cleanup detach before attach.
      if (target.tabId !== undefined && attachedSet.has(target.tabId)) {
        attachedSet.delete(target.tabId);
        order.push(`detach:${target.tabId}`);
      }
    });
    chrome.debugger.sendCommand = vi.fn(async (target: { tabId?: number }, method: string, params?: unknown) => {
      if (method === 'Page.handleJavaScriptDialog') {
        order.push(`dialog-accepted:${target.tabId}:${(params as { accept?: boolean })?.accept}`);
      }
      return {};
    });

    // Part 1: closeExistingWindowTab on the last live http(s) tab falls back to about:blank
    // and must NOT detach before async beforeunload dialog is accepted and about:blank settles.
    tabs.splice(
      0,
      tabs.length,
      { id: 60, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=1', title: 'Publish', active: true, status: 'complete', groupId: -1 },
    );
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { url?: string; active?: boolean }) => {
      const tab = tabs.find(t => t.id === tabId)!;
      order.push(`update:${tabId}:${updates.url}`);
      // Chrome resolves tabs.update before beforeunload fires and before navigation completes.
      tab.status = 'loading';
      setTimeout(async () => {
        for (const listener of [...dialogListeners]) {
          await listener({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
        }
        if (updates.url !== undefined) tab.url = updates.url;
        tab.status = 'complete';
        order.push(`blank-settled:${tabId}`);
        for (const listener of [...updatedListeners]) {
          listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
        }
      }, 20);
      return tab;
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.closeExistingWindowTab(60);

    expect(order).toEqual([
      'attach:60',
      'update:60:about:blank',
      'dialog-accepted:60:true',
      'blank-settled:60',
      'detach:60',
    ]);

    // Part 2: closeTabQuietly on a live http(s) tab keeps CDP attached across async beforeunload
    // and does NOT call debugger.detach when removal succeeds (tabs.onRemoved cleans up).
    order.length = 0;
    tabs.splice(
      0,
      tabs.length,
      { id: 61, windowId: 1, url: 'https://qn.taobao.com/home.htm/SellManage/all', title: 'Keep', active: true, status: 'complete', groupId: -1 },
      { id: 62, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=2', title: 'CloseMe', active: false, status: 'complete', groupId: -1 },
    );
    chrome.tabs.remove = vi.fn(async (tabId: number) => {
      order.push(`remove:${tabId}`);
      setTimeout(async () => {
        for (const listener of [...dialogListeners]) {
          await listener({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
        }
        const idx = tabs.findIndex(t => t.id === tabId);
        if (idx >= 0) tabs.splice(idx, 1);
        order.push(`removed-event:${tabId}`);
        for (const listener of [...removedListeners]) {
          await listener(tabId);
        }
      }, 20);
    });

    await mod.__test__.closeTabQuietly(62);
    expect(order).toEqual([
      'attach:62',
      'remove:62',
      'dialog-accepted:62:true',
      'removed-event:62',
    ]);
    // No post-attach detach was issued on tab 62; tabs.onRemoved handles cleanup.
    expect(order).not.toContain('detach:62');

    // Part 3: closeTabQuietly MUST detach when chrome.tabs.remove fails.
    order.length = 0;
    tabs.push({ id: 63, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=3', title: 'FailRemove', active: false, status: 'complete', groupId: -1 });
    chrome.tabs.remove = vi.fn(async (tabId: number) => {
      order.push(`remove-fail:${tabId}`);
      throw new Error('Tabs cannot be edited right now');
    });

    await expect(mod.__test__.closeTabQuietly(63)).rejects.toThrow('Tabs cannot be edited right now');
    expect(order).toEqual([
      'attach:63',
      'remove-fail:63',
      'detach:63',
    ]);

    // Part 4: discarded tabs skip CDP attach before removal.
    order.length = 0;
    tabs.push({ id: 64, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=4', title: 'Discarded', active: false, status: 'complete', discarded: true, groupId: -1 });
    chrome.tabs.remove = vi.fn(async (tabId: number) => {
      order.push(`remove:${tabId}`);
      const idx = tabs.findIndex(t => t.id === tabId);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    await mod.__test__.closeTabQuietly(64);
    expect(order).toEqual(['remove:64']);

    // Part 5: if a live http(s) tab still survives after chrome.tabs.remove resolves
    // (e.g. close canceled) and the settle timeout elapses, closeTabQuietly detaches CDP.
    order.length = 0;
    tabs.push({ id: 65, windowId: 1, url: 'https://item.upload.taobao.com/sell/v2/publish.htm?itemId=5', title: 'Surviving', active: false, status: 'complete', groupId: -1 });
    chrome.tabs.remove = vi.fn(async (tabId: number) => {
      order.push(`remove-noop:${tabId}`);
    });
    vi.useFakeTimers();
    try {
      const pendingClose = mod.__test__.closeTabQuietly(65);
      await vi.advanceTimersByTimeAsync(2500);
      await pendingClose;
    } finally {
      vi.useRealTimers();
    }
    expect(order).toEqual([
      'attach:65',
      'remove-noop:65',
      'detach:65',
    ]);
  });

  it('preserves a blank tab with armed network capture during existing-window navigate instead of adopting another tab', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 70, windowId: 1, url: 'about:blank', title: '', active: false, status: 'complete', groupId: -1 },
      { id: 71, windowId: 1, url: 'https://www.goofish.com/item?id=old-item', title: 'Old Item', active: true, status: 'complete', groupId: -1 },
    );
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { url?: string }) => {
      const tab = tabs.find(t => t.id === tabId)!;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    const startCapture = vi.fn(async (tabId: number) => { armedTabs.add(tabId); });
    const readCapture = vi.fn(async (tabId: number) => armedTabs.has(tabId) ? [{ url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/' }] : []);
    const detachMock = vi.fn(async (tabId: number) => { armedTabs.delete(tabId); });
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      startNetworkCapture: startCapture,
      readNetworkCapture: readCapture,
      detach: detachMock,
    }));

    const mod = await import('./background');
    const session = 'site:goofish:ephemeral-blank-capture';
    const leaseKey = adapterKey(session);
    // Simulate a session that already owns blank tab 70 with network capture armed
    // (the exact state created when startNetworkCapture ran on a blank tab before goto).
    mod.__test__.sessionOverrides.set(leaseKey, { tabPlacement: 'existing-window', lifecycle: 'ephemeral' });
    mod.__test__.setSession(leaseKey, {
      windowId: 1,
      owned: true,
      preferredTabId: 70,
    });
    armedTabs.add(70);

    // Navigate WITHOUT cmd.page (even an older CLI that doesn't cache startNetworkCapture's page).
    const nav = await mod.__test__.handleCommand({
      id: 'capture-nav-no-page',
      action: 'navigate',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      url: 'https://www.goofish.com/item?id=999999',
    });
    expect(nav).toMatchObject({ ok: true, page: 'target-70' });
    // Tab 70 stayed owned and navigated directly; capture remained armed and was not detached.
    expect(mod.__test__.getSession(leaseKey)).toMatchObject({
      preferredTabId: 70,
      ownedTabIds: [70],
    });
    expect(armedTabs.has(70)).toBe(true);
    expect(detachMock).not.toHaveBeenCalledWith(70);

    // Subsequent network-capture-read with target-70 succeeds without tab_not_owned.
    const captured = await mod.__test__.handleCommand({
      id: 'capture-read-after-nav',
      action: 'network-capture-read',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-70',
    });
    expect(captured).toMatchObject({
      ok: true,
      page: 'target-70',
      data: [{ url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/' }],
    });
  });

  it('reloads instead of taking the same-URL fast-path when network capture is armed on the target tab', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 80, windowId: 1, url: 'https://www.goofish.com/item?id=123456', title: 'Same Item', active: true, status: 'complete', groupId: -1 },
    );
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    const reloadMock = vi.fn(async (tabId: number) => {
      const tab = tabs.find(t => t.id === tabId)!;
      tab.status = 'loading';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'loading' }, tab as chrome.tabs.Tab);
      }
      tab.status = 'complete';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
    });
    Object.assign(chrome.tabs, { reload: reloadMock });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
      readNetworkCapture: vi.fn(async () => [{ url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/' }]),
      detach: detachMock,
    }));

    const mod = await import('./background');
    const session = 'site:goofish:same-url-retry';

    const startRes = await mod.__test__.handleCommand({
      id: 'same-url-capture-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(startRes).toMatchObject({ ok: true, page: 'target-80' });
    expect(armedTabs.has(80)).toBe(true);

    const navRes = await mod.__test__.handleCommand({
      id: 'same-url-capture-nav',
      action: 'navigate',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-80',
      url: 'https://www.goofish.com/item?id=123456',
    });
    expect(navRes).toMatchObject({ ok: true, page: 'target-80', data: { timedOut: false } });
    expect(reloadMock).toHaveBeenCalledWith(80);
    expect(detachMock).not.toHaveBeenCalled();
    expect(updatedListeners).toHaveLength(0);
  });

  it('ignores stale pre-reload same-URL complete events until new loading starts and cleans up on timeout', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 81, windowId: 1, url: 'https://www.goofish.com/item?id=555555', title: 'Same Item', active: true, status: 'complete', groupId: -1 },
    );
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    let newLoadFinished = false;
    const reloadMock = vi.fn(async (tabId: number) => {
      const tab = tabs.find(t => t.id === tabId)!;
      // Emit a stale same-URL complete event BEFORE the new load starts.
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      // Delay the real loading -> complete transition past the 100ms polling check
      // so both the event listener and the polling path must reject stale complete.
      setTimeout(() => {
        tab.status = 'loading';
        for (const listener of [...updatedListeners]) {
          listener(tabId, { status: 'loading' }, tab as chrome.tabs.Tab);
        }
        setTimeout(() => {
          tab.status = 'complete';
          newLoadFinished = true;
          for (const listener of [...updatedListeners]) {
            listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
          }
        }, 20);
      }, 140);
    });
    Object.assign(chrome.tabs, { reload: reloadMock });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      hasAnyActiveNetworkCapture: vi.fn(() => armedTabs.size > 0),
      startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
      readNetworkCapture: vi.fn(async () => []),
      detach: detachMock,
    }));

    const mod = await import('./background');
    const session = 'site:goofish:stale-complete-reload';

    const startRes = await mod.__test__.handleCommand({
      id: 'stale-complete-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(startRes).toMatchObject({ ok: true, page: 'target-81' });

    const navRes = await mod.__test__.handleCommand({
      id: 'stale-complete-nav',
      action: 'navigate',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-81',
      url: 'https://www.goofish.com/item?id=555555',
    });
    expect(newLoadFinished).toBe(true);
    expect(navRes).toMatchObject({ ok: true, page: 'target-81', data: { timedOut: false } });
    expect(updatedListeners).toHaveLength(0);
    expect(detachMock).not.toHaveBeenCalled();

    // Timeout cleanup: if only a stale complete arrives and the new load never begins,
    // navigate must time out cleanly, remove its listener, and keep capture armed.
    reloadMock.mockImplementationOnce(async (tabId: number) => {
      const tab = tabs.find(t => t.id === tabId)!;
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
    });
    vi.useFakeTimers();
    try {
      const timeoutNavPromise = mod.__test__.handleCommand({
        id: 'stale-complete-timeout',
        action: 'navigate',
        surface: 'adapter',
        session,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        page: 'target-81',
        url: 'https://www.goofish.com/item?id=555555',
      });
      await vi.advanceTimersByTimeAsync(15_100);
      const timeoutNavRes = await timeoutNavPromise;
      expect(timeoutNavRes).toMatchObject({ ok: true, page: 'target-81', data: { timedOut: true } });
    } finally {
      vi.useRealTimers();
    }
    expect(updatedListeners).toHaveLength(0);
    expect(detachMock).not.toHaveBeenCalled();
  });

  it('waits for new loading when navigating to the same URL on an already-loading tab with armed capture (event, 100ms poll, and pre-existing loading snapshot)', async () => {
    for (const mode of ['event-stale-complete', 'poll-stale-complete', 'preexisting-loading-past-100ms'] as const) {
      vi.resetModules();
      const { chrome, tabs } = createChromeMock();
      tabs.splice(
        0,
        tabs.length,
        { id: 81, windowId: 1, url: 'https://www.goofish.com/item?id=555555', title: 'Same Item', active: true, status: 'complete', groupId: -1 },
      );
      const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
      chrome.tabs.onUpdated = {
        addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
        removeListener: vi.fn((fn) => {
          const idx = updatedListeners.indexOf(fn);
          if (idx >= 0) updatedListeners.splice(idx, 1);
        }),
      };
      let newLoadFinished = false;
      const triggerMock = vi.fn(async (tabId: number) => {
        const tab = tabs.find(t => t.id === tabId)!;
        if (mode === 'event-stale-complete') {
          // Old loading page finishes immediately and emits a stale same-URL complete event.
          tab.status = 'complete';
          for (const listener of [...updatedListeners]) {
            listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
          }
        } else if (mode === 'poll-stale-complete') {
          // Old loading page transitions to complete silently without firing onUpdated;
          // the 100ms checkTimer must NOT treat that stale complete as the new load.
          tab.status = 'complete';
        } else {
          // Old page remains 'loading' across the 100ms checkTimer, then finishes at 120ms.
          // checkTimer must NOT treat the pre-existing 'loading' snapshot as new-load start.
          setTimeout(() => {
            tab.status = 'complete';
            for (const listener of [...updatedListeners]) {
              listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
            }
          }, 120);
        }
        // New navigation starts at 140ms and finishes at 160ms.
        setTimeout(() => {
          tab.status = 'loading';
          for (const listener of [...updatedListeners]) {
            listener(tabId, { status: 'loading' }, tab as chrome.tabs.Tab);
          }
          setTimeout(() => {
            tab.status = 'complete';
            newLoadFinished = true;
            for (const listener of [...updatedListeners]) {
              listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
            }
          }, 20);
        }, 140);
        return tab;
      });
      if (mode === 'preexisting-loading-past-100ms') {
        Object.assign(chrome.tabs, { reload: triggerMock });
      } else {
        // Test the tabs.update fallback path (no chrome.tabs.reload available).
        chrome.tabs.update = triggerMock as unknown as typeof chrome.tabs.update;
      }
      Object.assign(chrome.windows, {
        getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
      });
      vi.stubGlobal('chrome', chrome);

      const armedTabs = new Set<number>();
      const detachMock = vi.fn(async () => {});
      vi.doMock('./cdp', () => ({
        registerListeners: vi.fn(),
        registerFrameTracking: vi.fn(),
        ensureAttached: vi.fn(async () => {}),
        hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
        hasAnyActiveNetworkCapture: vi.fn(() => armedTabs.size > 0),
        startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
        readNetworkCapture: vi.fn(async () => []),
        detach: detachMock,
      }));

      const mod = await import('./background');
      const session = `site:goofish:loading-same-url:${mode}`;

      const startRes = await mod.__test__.handleCommand({
        id: `start-${mode}`,
        action: 'network-capture-start',
        surface: 'adapter',
        session,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
      });
      expect(startRes).toMatchObject({ ok: true, page: 'target-81' });

      // Old page is still loading the same URL when navigate() is invoked.
      tabs[0].status = 'loading';

      const navRes = await mod.__test__.handleCommand({
        id: `nav-${mode}`,
        action: 'navigate',
        surface: 'adapter',
        session,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        page: 'target-81',
        url: 'https://www.goofish.com/item?id=555555',
      });
      expect(newLoadFinished).toBe(true);
      expect(navRes).toMatchObject({ ok: true, page: 'target-81', data: { timedOut: false } });
      expect(triggerMock).toHaveBeenCalledTimes(1);
      expect(updatedListeners).toHaveLength(0);
      expect(detachMock).not.toHaveBeenCalled();
    }
  });

  it('handles fast completion, redirect, and timeout cleanup for same-URL navigation on an already-loading tab with armed capture', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 82, windowId: 1, url: 'https://www.goofish.com/item?id=666666', title: 'Same Item', active: true, status: 'complete', groupId: -1 },
    );
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    const reloadMock = vi.fn(async (tabId: number) => {
      const tab = tabs.find(t => t.id === tabId)!;
      tab.status = 'loading';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'loading' }, tab as chrome.tabs.Tab);
      }
      tab.status = 'complete';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
    });
    Object.assign(chrome.tabs, { reload: reloadMock });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      hasAnyActiveNetworkCapture: vi.fn(() => armedTabs.size > 0),
      startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
      readNetworkCapture: vi.fn(async () => []),
      detach: detachMock,
    }));

    const mod = await import('./background');
    const session = 'site:goofish:loading-same-url-lifecycle';

    const startRes = await mod.__test__.handleCommand({
      id: 'loading-lifecycle-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(startRes).toMatchObject({ ok: true, page: 'target-82' });

    // 1. Fast completion during trigger while tab was previously loading.
    tabs[0].status = 'loading';
    const fastRes = await mod.__test__.handleCommand({
      id: 'loading-lifecycle-fast',
      action: 'navigate',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-82',
      url: 'https://www.goofish.com/item?id=666666',
    });
    expect(fastRes).toMatchObject({ ok: true, page: 'target-82', data: { timedOut: false } });
    expect(reloadMock).toHaveBeenCalledWith(82);
    expect(updatedListeners).toHaveLength(0);

    // 2. Redirect to a different URL resolves immediately even without a 'loading' event.
    tabs[0].status = 'loading';
    reloadMock.mockImplementationOnce(async (tabId: number) => {
      const tab = tabs.find(t => t.id === tabId)!;
      tab.url = 'https://www.goofish.com/login?redirect=item';
      tab.status = 'complete';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
    });
    const redirectRes = await mod.__test__.handleCommand({
      id: 'loading-lifecycle-redirect',
      action: 'navigate',
      surface: 'adapter',
      session,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-82',
      url: 'https://www.goofish.com/item?id=666666',
    });
    expect(redirectRes).toMatchObject({
      ok: true,
      page: 'target-82',
      data: { url: 'https://www.goofish.com/login?redirect=item', timedOut: false },
    });
    expect(updatedListeners).toHaveLength(0);

    // 3. Timeout cleanup when tab stays in pre-existing loading / stale complete and never starts a new load.
    tabs[0].url = 'https://www.goofish.com/item?id=666666';
    tabs[0].status = 'loading';
    reloadMock.mockImplementationOnce(async () => {
      // Tab remains in its pre-existing 'loading' state past 100ms, then finishes old load at 200ms.
      setTimeout(() => {
        tabs[0].status = 'complete';
        for (const listener of [...updatedListeners]) {
          listener(82, { status: 'complete', url: tabs[0].url }, tabs[0] as chrome.tabs.Tab);
        }
      }, 200);
    });
    vi.useFakeTimers();
    try {
      const timeoutPromise = mod.__test__.handleCommand({
        id: 'loading-lifecycle-timeout',
        action: 'navigate',
        surface: 'adapter',
        session,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        page: 'target-82',
        url: 'https://www.goofish.com/item?id=666666',
      });
      await vi.advanceTimersByTimeAsync(15_100);
      const timeoutRes = await timeoutPromise;
      expect(timeoutRes).toMatchObject({ ok: true, page: 'target-82', data: { timedOut: true } });
    } finally {
      vi.useRealTimers();
    }
    expect(updatedListeners).toHaveLength(0);
    expect(detachMock).not.toHaveBeenCalled();
  });

  it('protects active ephemeral and persistent sessions across bidirectional startup, interleaved release, follow-up page calls, and bounded repeated runs', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 90, windowId: 1, url: 'https://www.goofish.com/item?id=111', title: 'Goofish', active: true, status: 'complete', groupId: -1 },
    );
    const updatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => { updatedListeners.push(fn); }),
      removeListener: vi.fn((fn) => {
        const idx = updatedListeners.indexOf(fn);
        if (idx >= 0) updatedListeners.splice(idx, 1);
      }),
    };
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { url?: string }) => {
      const tab = tabs.find(t => t.id === tabId)!;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...updatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    chrome.tabs.remove = vi.fn(async (id: number) => {
      const idx = tabs.findIndex(t => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
    });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      hasAnyActiveNetworkCapture: vi.fn(() => armedTabs.size > 0),
      startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
      readNetworkCapture: vi.fn(async (tabId: number) => armedTabs.has(tabId) ? [{ ok: true }] : []),
      detach: vi.fn(async (tabId: number) => { armedTabs.delete(tabId); }),
    }));

    const mod = await import('./background');
    const goofishSession = 'site:goofish:ephemeral-peer-guard';
    const qnSession = 'site:qn:order';

    // 1. Forward startup: ephemeral goofish starts first on tab 90, then persistent qn starts.
    const startRes = await mod.__test__.handleCommand({
      id: 'ephemeral-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session: goofishSession,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(startRes).toMatchObject({ ok: true, page: 'target-90' });

    const peerNav = await mod.__test__.handleCommand({
      id: 'peer-qn-nav',
      action: 'navigate',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      url: 'https://qn.taobao.com/home.htm/trade-platform/tp/sold',
    });
    expect(peerNav.ok).toBe(true);
    expect(peerNav.page).not.toBe('target-90');
    expect(tabs.some(t => t.id === 90)).toBe(true);
    expect(mod.__test__.getSession(adapterKey(goofishSession))).toMatchObject({
      preferredTabId: 90,
      ownedTabIds: [90],
    });

    const readRes = await mod.__test__.handleCommand({
      id: 'ephemeral-read',
      action: 'network-capture-read',
      surface: 'adapter',
      session: goofishSession,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: 'target-90',
    });
    expect(readRes).toMatchObject({ ok: true, page: 'target-90', data: [{ ok: true }] });

    // Releasing goofish MUST NOT sweep or invalidate qn's persistent page/session.
    const closeRes = await mod.__test__.handleCommand({
      id: 'ephemeral-release',
      action: 'close-window',
      surface: 'adapter',
      session: goofishSession,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
    });
    expect(closeRes.ok).toBe(true);
    expect(mod.__test__.getSession(adapterKey(goofishSession))).toBeNull();
    expect(armedTabs.has(90)).toBe(false);
    expect(mod.__test__.getSession(adapterKey(qnSession))).not.toBeNull();

    // qn follow-up navigate using peerNav.page MUST succeed (no stale page identity!).
    const peerFollowUp = await mod.__test__.handleCommand({
      id: 'peer-qn-followup',
      action: 'navigate',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      page: peerNav.page,
      url: 'https://qn.taobao.com/home.htm/trade-platform/tp/unshipped',
    });
    expect(peerFollowUp).toMatchObject({ ok: true, page: peerNav.page });
    // After goofish released, qn's navigate converged the unowned tab 90 away cleanly.
    expect(tabs).toHaveLength(1);

    // 2. Reverse startup + interleaved release: qn is already active (between RPCs),
    // goofish starts concurrently and MUST NOT adopt/steal qn's tab.
    const goofishReverse = 'site:goofish:ephemeral-reverse';
    const reverseStart = await mod.__test__.handleCommand({
      id: 'reverse-goofish-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session: goofishReverse,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(reverseStart.ok).toBe(true);
    expect(reverseStart.page).not.toBe(peerNav.page);
    expect(tabs).toHaveLength(2);

    const reverseGoofishNav = await mod.__test__.handleCommand({
      id: 'reverse-goofish-nav',
      action: 'navigate',
      surface: 'adapter',
      session: goofishReverse,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: reverseStart.page,
      url: 'https://www.goofish.com/item?id=222',
    });
    expect(reverseGoofishNav).toMatchObject({ ok: true, page: reverseStart.page });

    // Both sessions still succeed with their own page identities.
    const qnMidNav = await mod.__test__.handleCommand({
      id: 'reverse-qn-mid-nav',
      action: 'navigate',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      page: peerNav.page,
      url: 'https://qn.taobao.com/home.htm/trade-platform/tp/sold?page=2',
    });
    expect(qnMidNav).toMatchObject({ ok: true, page: peerNav.page });

    // Interleaved release: qn releases FIRST while goofish is still active with capture armed.
    const qnRelease = await mod.__test__.handleCommand({
      id: 'reverse-qn-release',
      action: 'close-window',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
    });
    expect(qnRelease.ok).toBe(true);
    expect(mod.__test__.getSession(adapterKey(qnSession))).toBeNull();

    // goofish still reads capture and navigates on its own page after qn released.
    const reverseRead = await mod.__test__.handleCommand({
      id: 'reverse-goofish-read',
      action: 'network-capture-read',
      surface: 'adapter',
      session: goofishReverse,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      page: reverseStart.page,
    });
    expect(reverseRead).toMatchObject({ ok: true, page: reverseStart.page, data: [{ ok: true }] });

    const reverseClose = await mod.__test__.handleCommand({
      id: 'reverse-goofish-close',
      action: 'close-window',
      surface: 'adapter',
      session: goofishReverse,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
    });
    expect(reverseClose.ok).toBe(true);

    // 3. Repeated runs alongside an active persistent qn session stay bounded at <= 2 tabs.
    const qnSteady = await mod.__test__.handleCommand({
      id: 'steady-qn-nav',
      action: 'navigate',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      url: 'https://qn.taobao.com/home.htm/trade-platform/tp/sold',
    });
    expect(qnSteady.ok).toBe(true);

    for (let i = 1; i <= 5; i++) {
      const iterSession = `site:goofish:ephemeral-repeat-${i}`;
      const iterStart = await mod.__test__.handleCommand({
        id: `repeat-start-${i}`,
        action: 'network-capture-start',
        surface: 'adapter',
        session: iterSession,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
      });
      expect(iterStart.ok).toBe(true);
      expect(iterStart.page).not.toBe(qnSteady.page);

      const iterNav = await mod.__test__.handleCommand({
        id: `repeat-nav-${i}`,
        action: 'navigate',
        surface: 'adapter',
        session: iterSession,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        page: iterStart.page,
        url: `https://www.goofish.com/item?id=${300 + i}`,
      });
      expect(iterNav).toMatchObject({ ok: true, page: iterStart.page });
      expect(tabs.length).toBeLessThanOrEqual(2);

      const iterRead = await mod.__test__.handleCommand({
        id: `repeat-read-${i}`,
        action: 'network-capture-read',
        surface: 'adapter',
        session: iterSession,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
        page: iterStart.page,
      });
      expect(iterRead).toMatchObject({ ok: true, page: iterStart.page, data: [{ ok: true }] });

      const iterClose = await mod.__test__.handleCommand({
        id: `repeat-close-${i}`,
        action: 'close-window',
        surface: 'adapter',
        session: iterSession,
        siteSession: 'ephemeral',
        tabPlacement: 'existing-window',
      });
      expect(iterClose.ok).toBe(true);
      expect(tabs.length).toBeLessThanOrEqual(2);
    }

    // qn persistent session remains intact after all repeated ephemeral cycles.
    const qnFinal = await mod.__test__.handleCommand({
      id: 'steady-qn-final',
      action: 'navigate',
      surface: 'adapter',
      session: qnSession,
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      page: qnSteady.page,
      url: 'https://qn.taobao.com/home.htm/trade-platform/tp/unshipped',
    });
    expect(qnFinal).toMatchObject({ ok: true, page: qnSteady.page });
    expect(tabs).toHaveLength(1);
  });

  it('rejects runtime.reload during inter-RPC capture or ephemeral session gaps and allows reload once idle', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(
      0,
      tabs.length,
      { id: 95, windowId: 1, url: 'https://www.goofish.com/item?id=95', title: 'Goofish', active: true, status: 'complete', groupId: -1 },
    );
    const reload = vi.fn();
    Object.assign(chrome.runtime, { reload });
    Object.assign(chrome.windows, {
      getAll: vi.fn(async () => [{ id: 1, type: 'normal', focused: false, state: 'normal' }]),
    });
    vi.stubGlobal('chrome', chrome);

    const armedTabs = new Set<number>();
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      registerFrameTracking: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      hasActiveNetworkCapture: vi.fn((tabId: number) => armedTabs.has(tabId)),
      hasAnyActiveNetworkCapture: vi.fn(() => armedTabs.size > 0),
      startNetworkCapture: vi.fn(async (tabId: number) => { armedTabs.add(tabId); }),
      readNetworkCapture: vi.fn(async () => []),
      detach: vi.fn(async (tabId: number) => { armedTabs.delete(tabId); }),
    }));

    const mod = await import('./background');
    const goofishSession = 'site:goofish:reload-gap-guard';

    // Start capture on an ephemeral session; once start returns, activeCommandCounts is 0.
    const startRes = await mod.__test__.handleCommand({
      id: 'reload-gap-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session: goofishSession,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
      pattern: '/h5/mtop.taobao.idle.pc.detail/1.0/',
    });
    expect(startRes).toMatchObject({ ok: true, page: 'target-95' });

    // Calling runtime.reload in the gap between capture-start and goto/read MUST be rejected.
    const busyWhileArmed = await mod.__test__.handleCommand({
      id: 'reload-during-capture-gap',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });
    expect(busyWhileArmed).toMatchObject({ ok: false, errorCode: 'extension_reload_busy' });
    expect(reload).not.toHaveBeenCalled();

    // Even if capture is detached before close-window, the active ephemeral lease still blocks reload.
    armedTabs.delete(95);
    const busyWhileEphemeral = await mod.__test__.handleCommand({
      id: 'reload-during-ephemeral-gap',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });
    expect(busyWhileEphemeral).toMatchObject({ ok: false, errorCode: 'extension_reload_busy' });

    // Releasing the ephemeral lease clears the guard, unless a persistent session still has armed capture.
    const closeRes = await mod.__test__.handleCommand({
      id: 'reload-gap-close',
      action: 'close-window',
      surface: 'adapter',
      session: goofishSession,
      siteSession: 'ephemeral',
      tabPlacement: 'existing-window',
    });
    expect(closeRes.ok).toBe(true);

    // Persistent session with armed capture also blocks runtime.reload until capture clears.
    const persistentStart = await mod.__test__.handleCommand({
      id: 'persistent-capture-start',
      action: 'network-capture-start',
      surface: 'adapter',
      session: 'site:qn:order',
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      pattern: '/api/',
    });
    expect(persistentStart.ok).toBe(true);
    const busyWhilePersistentCapture = await mod.__test__.handleCommand({
      id: 'reload-during-persistent-capture',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });
    expect(busyWhilePersistentCapture).toMatchObject({ ok: false, errorCode: 'extension_reload_busy' });

    // Once persistent capture clears and no ephemeral/in-flight work remains, runtime.reload succeeds.
    armedTabs.clear();
    const okReload = await mod.__test__.handleCommand({
      id: 'reload-when-idle',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });
    expect(okReload).toMatchObject({ ok: true, data: { reloading: true } });
  });
});
