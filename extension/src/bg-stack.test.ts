import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type DebuggerEventListener = (source: { tabId?: number }, method: string, params?: unknown) => void;
type TabUpdateListener = (tabId: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void;

function createCdpChromeMock(initialTab: Partial<chrome.tabs.Tab> = {}) {
  const debuggerEvents: DebuggerEventListener[] = [];
  let tabState: chrome.tabs.Tab = {
    id: 10,
    windowId: 1,
    index: 0,
    active: false,
    pinned: false,
    highlighted: false,
    incognito: false,
    selected: false,
    discarded: false,
    autoDiscardable: true,
    groupId: -1,
    status: 'complete',
    url: 'https://myseller.taobao.com/home.htm/SellManage/all',
    ...initialTab,
  };

  const sendCommand = vi.fn(async (_target: unknown, method: string) => {
    if (method === 'Runtime.evaluate') return { result: { value: 'ok' } };
    return {};
  });

  const chromeMock = {
    tabs: {
      get: vi.fn(async () => ({ ...tabState })),
      update: vi.fn(async (_id: number, props: Partial<chrome.tabs.Tab>) => {
        tabState = { ...tabState, ...props };
        return { ...tabState };
      }),
      reload: vi.fn(async () => {
        tabState = { ...tabState, discarded: false, status: 'complete' };
      }),
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand,
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn((fn: DebuggerEventListener) => { debuggerEvents.push(fn); }) },
    },
    runtime: { id: 'opencli-test' },
  };

  const fireDebuggerEvent = (method: string, params?: unknown) => {
    for (const fn of debuggerEvents) fn({ tabId: tabState.id }, method, params);
  };

  return { chromeMock, sendCommand, fireDebuggerEvent, getTab: () => tabState };
}

describe('local v2.2.0 bg-stack cdp protections', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('auto-accepts beforeunload dialogs on owned tabs without affecting non-owned tabs', async () => {
    const mock = createCdpChromeMock();
    vi.stubGlobal('chrome', mock.chromeMock);
    const cdp = await import('./cdp');
    cdp.registerListeners();

    cdp.setAutoAcceptBeforeUnload(10, true);
    await cdp.ensureAttached(10);
    mock.sendCommand.mockClear();

    mock.fireDebuggerEvent('Page.javascriptDialogOpening', { type: 'beforeunload', message: 'Leave?' });
    await Promise.resolve();

    expect(mock.sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      'Page.handleJavaScriptDialog',
      { accept: true },
    );
    expect(cdp.getDialogState(10)).toBeNull();
  });

  it('prevents auto-discard and revives discarded owned tabs', async () => {
    const mock = createCdpChromeMock({ discarded: true, status: 'unloaded', autoDiscardable: true });
    vi.stubGlobal('chrome', mock.chromeMock);
    const cdp = await import('./cdp');

    cdp.setOwnedTabProtection(10, true);
    await cdp.ensureAttached(10);

    expect(mock.chromeMock.tabs.update).toHaveBeenCalledWith(10, { autoDiscardable: false });
    expect(mock.chromeMock.tabs.reload).toHaveBeenCalledWith(10);
    expect(mock.chromeMock.debugger.attach).toHaveBeenCalledWith({ tabId: 10 }, '1.3');
  });

  it('bounds network capture entries to 500 and expires idle captures after 5 minutes', async () => {
    vi.useFakeTimers();
    const mock = createCdpChromeMock();
    vi.stubGlobal('chrome', mock.chromeMock);
    const cdp = await import('./cdp');
    cdp.registerListeners();

    await cdp.startNetworkCapture(10, 'api/');
    expect(cdp.hasActiveNetworkCapture(10)).toBe(true);
    expect(cdp.hasAnyActiveNetworkCapture()).toBe(true);

    for (let i = 0; i < cdp.CDP_MAX_NETWORK_CAPTURE_ENTRIES + 20; i++) {
      mock.fireDebuggerEvent('Network.requestWillBeSent', {
        requestId: `req-${i}`,
        request: { url: `https://example.test/api/item/${i}`, method: 'GET', headers: {} },
      });
    }

    const captured = await cdp.readNetworkCapture(10);
    expect(captured).toHaveLength(cdp.CDP_MAX_NETWORK_CAPTURE_ENTRIES);
    expect(captured[0].requestId).toBe('req-20');

    await vi.advanceTimersByTimeAsync(cdp.CDP_NETWORK_CAPTURE_IDLE_TTL_MS + 100);
    expect(cdp.hasActiveNetworkCapture(10)).toBe(false);
    expect(cdp.hasAnyActiveNetworkCapture()).toBe(false);
  });
});

describe('local v2.2.0 bg-stack existing-window workflow', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('adopts matching idle tab, sweeps extra idle tabs, keeps pinned/peer tabs, and reloads same-URL when capture is armed', async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [1, {
        id: 1, windowId: 100, index: 0, active: true, pinned: true, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://pinned.example/', title: 'Pinned',
      }],
      [2, {
        id: 2, windowId: 100, index: 1, active: false, pinned: false, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://myseller.taobao.com/home.htm/SellManage/all', title: 'SellManage',
      }],
      [3, {
        id: 3, windowId: 100, index: 2, active: false, pinned: false, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://idle-extra.example/', title: 'Extra Idle',
      }],
    ]);
    const tabUpdateListeners: TabUpdateListener[] = [];
    const tabRemoveListeners: Array<(tabId: number) => void> = [];
    let captureArmedOnTab2 = false;

    const chromeMock = {
      windows: {
        getAll: vi.fn(async () => [{ id: 100, focused: true, state: 'normal', type: 'normal' }]),
        get: vi.fn(async (id: number) => ({ id, focused: true, state: 'normal', type: 'normal' })),
        onRemoved: { addListener: vi.fn() },
      },
      tabs: {
        query: vi.fn(async (q?: { windowId?: number }) =>
          [...tabs.values()].filter(t => q?.windowId === undefined || t.windowId === q.windowId),
        ),
        get: vi.fn(async (id: number) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}`);
          return { ...tab };
        }),
        create: vi.fn(async (props: chrome.tabs.CreateProperties) => {
          const id = Math.max(...tabs.keys(), 0) + 1;
          const tab: chrome.tabs.Tab = {
            id, windowId: props.windowId ?? 100, index: tabs.size, active: props.active ?? false,
            pinned: false, highlighted: false, incognito: false, selected: false, discarded: false,
            autoDiscardable: true, groupId: -1, status: 'complete', url: props.url ?? 'about:blank',
          };
          tabs.set(id, tab);
          return { ...tab };
        }),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => {
          const tab = tabs.get(id)!;
          const updated = { ...tab, ...props, status: 'complete' as const };
          tabs.set(id, updated);
          for (const fn of tabUpdateListeners) fn(id, { status: 'complete', url: updated.url }, updated);
          return { ...updated };
        }),
        reload: vi.fn(async (id: number) => {
          const tab = tabs.get(id)!;
          for (const fn of tabUpdateListeners) fn(id, { status: 'loading' }, { ...tab, status: 'loading' });
          for (const fn of tabUpdateListeners) fn(id, { status: 'complete', url: tab.url }, { ...tab, status: 'complete' });
        }),
        remove: vi.fn(async (id: number) => {
          tabs.delete(id);
          for (const fn of tabRemoveListeners) fn(id);
        }),
        onUpdated: {
          addListener: vi.fn((fn: TabUpdateListener) => { tabUpdateListeners.push(fn); }),
          removeListener: vi.fn((fn: TabUpdateListener) => {
            const idx = tabUpdateListeners.indexOf(fn);
            if (idx >= 0) tabUpdateListeners.splice(idx, 1);
          }),
        },
        onRemoved: {
          addListener: vi.fn((fn: (tabId: number) => void) => { tabRemoveListeners.push(fn); }),
          removeListener: vi.fn((fn: (tabId: number) => void) => {
            const idx = tabRemoveListeners.indexOf(fn);
            if (idx >= 0) tabRemoveListeners.splice(idx, 1);
          }),
        },
        onCreated: { addListener: vi.fn() },
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        query: vi.fn(async () => []),
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({ targetInfo: { targetId: 'target-2' } })),
        getTargets: vi.fn(async () => [...tabs.values()].map(t => ({ tabId: t.id, id: `target-${t.id}`, type: 'page', url: t.url }))),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn() },
      },
      alarms: {
        create: vi.fn(),
        clear: vi.fn(async () => true),
        onAlarm: { addListener: vi.fn() },
      },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      runtime: {
        id: 'opencli-test',
        getManifest: vi.fn(() => ({ version: '1.0.29.1', permissions: ['debugger', 'tabs'] })),
        reload: vi.fn(),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
    };

    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('WebSocket', class MockWebSocket {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
    });
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      ensureAttached: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      setAutoAcceptBeforeUnload: vi.fn(),
      setOwnedTabProtection: vi.fn(),
      startNetworkCapture: vi.fn(async (tabId: number) => {
        if (tabId === 2) captureArmedOnTab2 = true;
      }),
      hasActiveNetworkCapture: vi.fn((tabId: number) => tabId === 2 && captureArmedOnTab2),
      hasAnyActiveNetworkCapture: vi.fn(() => captureArmedOnTab2),
      sendDebuggerCommand: vi.fn(async () => ({})),
    }));

    const bg = await import('./background');
    const navRes = await bg.__test__.handleCommand({
      id: 'nav-1',
      action: 'navigate',
      session: 'site:qn:product',
      surface: 'adapter',
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      url: 'https://myseller.taobao.com/home.htm/SellManage/all',
    });

    expect(navRes.ok).toBe(true);
    // Adopted tab 2, kept pinned tab 1, swept idle extra tab 3
    expect(tabs.has(1)).toBe(true);
    expect(tabs.has(2)).toBe(true);
    expect(tabs.has(3)).toBe(false);

    // Arm network capture on tab 2 -> reload must refuse while capture is armed
    const capRes = await bg.__test__.handleCommand({
      id: 'cap-1',
      action: 'network-capture-start',
      session: 'site:qn:product',
      surface: 'adapter',
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      pattern: 'mtop',
    });
    expect(capRes.ok).toBe(true);

    const busyReload = await bg.__test__.handleCommand({
      id: 'reload-busy',
      action: 'chrome-call',
      chromeMethod: 'runtime.reload',
    });
    expect(busyReload.ok).toBe(false);
    expect(busyReload.errorCode).toBe('extension_reload_busy');

    // Navigating to same URL with capture armed must trigger tabs.reload (not fast-path skip)
    const navSameRes = await bg.__test__.handleCommand({
      id: 'nav-same',
      action: 'navigate',
      session: 'site:qn:product',
      surface: 'adapter',
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      url: 'https://myseller.taobao.com/home.htm/SellManage/all',
    });
    expect(navSameRes.ok).toBe(true);
    expect(chromeMock.tabs.reload).toHaveBeenCalledWith(2);

    // Releasing lease in existing-window mode preserves the non-blank workbench tab 2
    captureArmedOnTab2 = false;
    const leaseKey = bg.__test__.getLeaseKey('site:qn:product', 'adapter');
    await bg.__test__.releaseLease(leaseKey);
    expect(tabs.has(2)).toBe(true);
    bg.__test__.resetReconnectState();
  });

  it('never sweeps sibling tabs or auto-accepts beforeunload on a bound user tab in existing-window mode', async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [1, {
        id: 1, windowId: 100, index: 0, active: true, pinned: true, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://pinned.example/', title: 'Pinned',
      }],
      [2, {
        id: 2, windowId: 100, index: 1, active: false, pinned: false, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://user.example/draft', title: 'Draft',
      }],
      [3, {
        id: 3, windowId: 100, index: 2, active: false, pinned: false, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://other.example/keep', title: 'Other User Tab',
      }],
    ]);
    const tabUpdateListeners: TabUpdateListener[] = [];
    const debuggerEventListeners: DebuggerEventListener[] = [];
    const sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'ok' } };
      return {};
    });

    const chromeMock = {
      windows: {
        getAll: vi.fn(async () => [{ id: 100, focused: true, state: 'normal', type: 'normal' }]),
        get: vi.fn(async (id: number) => ({ id, focused: true, state: 'normal', type: 'normal' })),
        onRemoved: { addListener: vi.fn() },
      },
      tabs: {
        query: vi.fn(async (q?: { windowId?: number }) =>
          [...tabs.values()].filter(t => q?.windowId === undefined || t.windowId === q.windowId),
        ),
        get: vi.fn(async (id: number) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}`);
          return { ...tab };
        }),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => {
          for (const fn of debuggerEventListeners) {
            fn({ tabId: id }, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: 'Unsaved changes' });
          }
          await Promise.resolve();
          const tab = tabs.get(id)!;
          const updated = { ...tab, ...props, status: 'complete' as const };
          tabs.set(id, updated);
          for (const fn of tabUpdateListeners) fn(id, { status: 'complete', url: updated.url }, updated);
          return { ...updated };
        }),
        remove: vi.fn(async (id: number) => { tabs.delete(id); }),
        onUpdated: {
          addListener: vi.fn((fn: TabUpdateListener) => { tabUpdateListeners.push(fn); }),
          removeListener: vi.fn((fn: TabUpdateListener) => {
            const idx = tabUpdateListeners.indexOf(fn);
            if (idx >= 0) tabUpdateListeners.splice(idx, 1);
          }),
        },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onCreated: { addListener: vi.fn() },
      },
      tabGroups: { TAB_GROUP_ID_NONE: -1, query: vi.fn(async () => []) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand,
        getTargets: vi.fn(async () => [...tabs.values()].map(t => ({ tabId: t.id, id: `target-${t.id}`, type: 'page', url: t.url }))),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn((fn: DebuggerEventListener) => { debuggerEventListeners.push(fn); }) },
      },
      alarms: { create: vi.fn(), clear: vi.fn(async () => true), onAlarm: { addListener: vi.fn() } },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      runtime: {
        id: 'opencli-test',
        getManifest: vi.fn(() => ({ version: '1.0.29.2', permissions: ['debugger', 'tabs'] })),
        reload: vi.fn(),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
    };

    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('WebSocket', class MockWebSocket {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
    });
    vi.doUnmock('./cdp');

    const bg = await import('./background');
    const bindRes = await bg.__test__.handleCommand({
      id: 'bind-1',
      action: 'bind',
      session: 'user-work',
      surface: 'browser',
      tabPlacement: 'existing-window',
      bindTabId: 2,
    });
    expect(bindRes.ok).toBe(true);

    const navRes = await bg.__test__.handleCommand({
      id: 'nav-bound-1',
      action: 'navigate',
      session: 'user-work',
      surface: 'browser',
      tabPlacement: 'existing-window',
      url: 'https://user.example/next',
    });
    expect(navRes.ok).toBe(true);
    expect(tabs.has(3)).toBe(true);
    expect(chromeMock.tabs.remove).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalledWith(
      { tabId: 2 },
      'Page.handleJavaScriptDialog',
      expect.objectContaining({ accept: true }),
    );
    bg.__test__.resetReconnectState();
  });

  it('revokes owned CDP flags when an owned workbench tab is released and later bound as a user tab', async () => {
    const tabs = new Map<number, chrome.tabs.Tab>([
      [1, {
        id: 1, windowId: 100, index: 0, active: true, pinned: true, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://pinned.example/', title: 'Pinned',
      }],
      [2, {
        id: 2, windowId: 100, index: 1, active: false, pinned: false, highlighted: false,
        incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
        status: 'complete', url: 'https://myseller.taobao.com/home.htm/SellManage/all', title: 'SellManage',
      }],
    ]);
    const tabUpdateListeners: TabUpdateListener[] = [];
    const debuggerEventListeners: DebuggerEventListener[] = [];
    const sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'ok' } };
      return {};
    });

    const chromeMock = {
      windows: {
        getAll: vi.fn(async () => [{ id: 100, focused: true, state: 'normal', type: 'normal' }]),
        get: vi.fn(async (id: number) => ({ id, focused: true, state: 'normal', type: 'normal' })),
        onRemoved: { addListener: vi.fn() },
      },
      tabs: {
        query: vi.fn(async (q?: { windowId?: number }) =>
          [...tabs.values()].filter(t => q?.windowId === undefined || t.windowId === q.windowId),
        ),
        get: vi.fn(async (id: number) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}`);
          return { ...tab };
        }),
        update: vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => {
          for (const fn of debuggerEventListeners) {
            fn({ tabId: id }, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: 'Unsaved' });
          }
          await Promise.resolve();
          const tab = tabs.get(id)!;
          const updated = { ...tab, ...props, status: 'complete' as const };
          tabs.set(id, updated);
          for (const fn of tabUpdateListeners) fn(id, { status: 'complete', url: updated.url }, updated);
          return { ...updated };
        }),
        remove: vi.fn(async (id: number) => { tabs.delete(id); }),
        onUpdated: {
          addListener: vi.fn((fn: TabUpdateListener) => { tabUpdateListeners.push(fn); }),
          removeListener: vi.fn((fn: TabUpdateListener) => {
            const idx = tabUpdateListeners.indexOf(fn);
            if (idx >= 0) tabUpdateListeners.splice(idx, 1);
          }),
        },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onCreated: { addListener: vi.fn() },
      },
      tabGroups: { TAB_GROUP_ID_NONE: -1, query: vi.fn(async () => []) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand,
        getTargets: vi.fn(async () => [...tabs.values()].map(t => ({ tabId: t.id, id: `target-${t.id}`, type: 'page', url: t.url }))),
        onDetach: { addListener: vi.fn() },
        onEvent: { addListener: vi.fn((fn: DebuggerEventListener) => { debuggerEventListeners.push(fn); }) },
      },
      alarms: { create: vi.fn(), clear: vi.fn(async () => true), onAlarm: { addListener: vi.fn() } },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      runtime: {
        id: 'opencli-test',
        getManifest: vi.fn(() => ({ version: '1.0.29.2', permissions: ['debugger', 'tabs'] })),
        reload: vi.fn(),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
    };

    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('WebSocket', class MockWebSocket {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      close = vi.fn();
    });
    vi.doUnmock('./cdp');

    const bg = await import('./background');
    // 1. Owned existing-window navigation adopts tab 2 and auto-accepts beforeunload
    const ownedNav = await bg.__test__.handleCommand({
      id: 'owned-nav-1',
      action: 'navigate',
      session: 'site:qn:product',
      surface: 'adapter',
      siteSession: 'persistent',
      tabPlacement: 'existing-window',
      url: 'https://myseller.taobao.com/home.htm/SellManage/on_sale',
    });
    expect(ownedNav.ok).toBe(true);
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 2 },
      'Page.handleJavaScriptDialog',
      { accept: true },
    );

    // 2. Release owned lease -> workbench tab 2 is preserved, owned flags revoked
    const leaseKey = bg.__test__.getLeaseKey('site:qn:product', 'adapter');
    await bg.__test__.releaseLease(leaseKey);
    expect(tabs.has(2)).toBe(true);

    // 3. User opens a sibling tab 4 and binds tab 2 as a user-bound session
    tabs.set(4, {
      id: 4, windowId: 100, index: 2, active: false, pinned: false, highlighted: false,
      incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1,
      status: 'complete', url: 'https://user.example/keep-me', title: 'Keep Me',
    });
    sendCommand.mockClear();
    chromeMock.tabs.remove.mockClear();

    const bindRes = await bg.__test__.handleCommand({
      id: 'rebind-2',
      action: 'bind',
      session: 'user-rebound',
      surface: 'browser',
      tabPlacement: 'existing-window',
      bindTabId: 2,
    });
    expect(bindRes.ok).toBe(true);

    const boundNav = await bg.__test__.handleCommand({
      id: 'bound-nav-2',
      action: 'navigate',
      session: 'user-rebound',
      surface: 'browser',
      tabPlacement: 'existing-window',
      url: 'https://myseller.taobao.com/home.htm/SellManage/warehouse',
    });
    expect(boundNav.ok).toBe(true);
    expect(tabs.has(4)).toBe(true);
    expect(chromeMock.tabs.remove).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalledWith(
      { tabId: 2 },
      'Page.handleJavaScriptDialog',
      expect.objectContaining({ accept: true }),
    );
    bg.__test__.resetReconnectState();
  });
});
