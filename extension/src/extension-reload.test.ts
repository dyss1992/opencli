import { describe, expect, it, vi } from 'vitest';
import { createExtensionReloader } from './extension-reload';

describe('createExtensionReloader', () => {
  it('acknowledges idle reload before scheduling runtime.reload', async () => {
    const scheduledCallbacks: Array<() => void> = [];
    let scheduledDelay = -1;
    const reload = vi.fn();
    const reloader = createExtensionReloader({
      ready: async () => {},
      isIdle: () => true,
      reload,
      schedule: (cb, delayMs) => {
        scheduledCallbacks.push(cb);
        scheduledDelay = delayMs;
      },
    });

    const result = await reloader.prepare({ id: 'reload-1', action: 'chrome-call', chromeMethod: 'runtime.reload' });
    expect(result).toEqual({ id: 'reload-1', ok: true, data: { reloading: true } });
    expect(reloader.isPending()).toBe(true);
    expect(reload).not.toHaveBeenCalled();

    reloader.acknowledge(result, true);
    expect(scheduledDelay).toBe(250);
    expect(reload).not.toHaveBeenCalled();

    scheduledCallbacks[0]?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('refuses reload while active commands are running', async () => {
    const reload = vi.fn();
    const reloader = createExtensionReloader({
      ready: async () => {},
      isIdle: () => false,
      reload,
      schedule: vi.fn(),
    });

    const result = await reloader.prepare({ id: 'reload-busy', action: 'chrome-call', chromeMethod: 'runtime.reload' });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('extension_reload_busy');
    expect(reloader.isPending()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('clears pending state when the acknowledgement fails to send', async () => {
    const schedule = vi.fn();
    const reloader = createExtensionReloader({
      ready: async () => {},
      isIdle: () => true,
      reload: vi.fn(),
      schedule,
    });

    const result = await reloader.prepare({ id: 'reload-drop', action: 'chrome-call', chromeMethod: 'runtime.reload' });
    reloader.acknowledge(result, false);
    expect(reloader.isPending()).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });
});
