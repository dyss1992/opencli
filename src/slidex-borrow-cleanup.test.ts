import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IPage } from './types.js';

vi.mock('./browser/daemon-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('./browser/daemon-client.js')>(),
  sendCommandFull: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

it('reports failed borrowed-page cleanup without losing a successful order read', async () => {
  const { sendCommandFull } = await import('./browser/daemon-client.js');
  const { createSlidexGuard } = await import('./slidex-auto-try.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-cleanup-log-'));
  vi.mocked(sendCommandFull).mockImplementation(async (action, options) => {
    if (action === 'chrome-call') return { id: 'tabs', ok: true, data: [{ id: 2, url: 'https://qn.taobao.com/home.htm/qn-order/unshipped' }] };
    if (action === 'tabs' && options?.op === 'borrow') return { id: 'borrow', ok: true, page: 'order-page', data: { url: 'https://qn.taobao.com/home.htm/qn-order/unshipped' } };
    if (action === 'close-window') throw new Error('connection lost during detach');
    throw new Error(`unexpected ${action}`);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const raw = {
    getActivePage: () => 'order-page',
    setActivePage: vi.fn(),
    evaluate: async () => ({ visible: false, url: 'https://qn.taobao.com/home.htm/qn-order/unshipped' }),
  } as unknown as IPage;
  try {
    const guard = createSlidexGuard(raw, { profile: 'x33gj5x7', session: 'test-qn-read', entry: 'qn/order-page', access: 'read' }, { directory });
    await expect(guard.run(async () => [{ order_id: 'verified' }])).resolves.toEqual([{ order_id: 'verified' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Page binding cleanup failed (x33gj5x7, test-qn-read)'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection lost during detach'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
