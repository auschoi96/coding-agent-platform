import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSqlStatement, type ApiCall } from '@app/server/install-record';

const id = '01ef1234-5678-9abc-def0-123456789abc';
const path = `/api/2.0/sql/statements/${id}`;
const pending = { statement_id: id, status: { state: 'PENDING' } };
const read = 'SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1';
const params = { tbl: 'cat.cap_evals.benchmark_examples' };
const timeout = 'a statement took over a minute: try again';
const runRead = (api: ApiCall) => runSqlStatement('wh', read, params, api, { cancelReadOnPollTimeout: true });

describe('runSqlStatement polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function withLastPoll(response: unknown) {
    let polls = 0;
    return vi.fn<ApiCall>((method) => Promise.resolve(method === 'GET' && ++polls === 20 ? response : pending));
  }

  it('returns the rows from the twentieth GET without canceling', async () => {
    const api = withLastPoll({ status: { state: 'SUCCEEDED' }, result: { data_array: [['1']] } });
    await Promise.all([expect(runRead(api)).resolves.toEqual([['1']]), vi.advanceTimersByTimeAsync(40_000)]);
    expect(api).toHaveBeenCalledTimes(21);
    expect(api).toHaveBeenLastCalledWith('GET', path);
  });

  it('preserves a terminal error on the twentieth GET', async () => {
    const api = withLastPoll({
      status: { state: 'FAILED', error: { error_code: 'DENIED', message: 'first line\nsecond line' } },
    });
    await Promise.all([
      expect(runRead(api)).rejects.toMatchObject({
        errorCode: 'DENIED',
        message: 'a statement failed: DENIED first line',
      }),
      vi.advanceTimersByTimeAsync(40_000),
    ]);
    expect(api).toHaveBeenCalledTimes(21);
    expect(api).toHaveBeenLastCalledWith('GET', path);
  });

  it('only cancels after the final pending GET and keeps the timeout if cancellation fails', async () => {
    const api = vi.fn<ApiCall>((_method, url) => {
      if (url.endsWith('/cancel')) return Promise.reject(new Error('already finished'));
      return Promise.resolve(pending);
    });
    const failed = expect(runRead(api)).rejects.toThrow(timeout);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(api).toHaveBeenCalledTimes(20);
    expect(api).toHaveBeenLastCalledWith('GET', path);
    await Promise.all([failed, vi.advanceTimersByTimeAsync(1)]);
    expect(api).toHaveBeenCalledTimes(22);
    expect(api).toHaveBeenNthCalledWith(21, 'GET', path);
    expect(api).toHaveBeenLastCalledWith('POST', `${path}/cancel`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns the original timeout within one second even if cancellation never settles', async () => {
    const api = vi.fn<ApiCall>((_method, url) =>
      url.endsWith('/cancel') ? new Promise<never>(() => {}) : Promise.resolve(pending)
    );
    const failed = vi.fn<(error: unknown) => void>();
    const done = runRead(api).catch(failed);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(api).toHaveBeenLastCalledWith('POST', `${path}/cancel`);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error(timeout));
    await done;
    expect(api).toHaveBeenCalledTimes(22);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'INSERT INTO t VALUES (1)',
    'WITH s AS (SELECT 1) INSERT INTO t SELECT * FROM s',
    'SELECT 1; DELETE FROM t',
    'SELECT * FROM cap_obs.change_approvals_v1',
    'SELECT current_user()',
    read,
  ])('leaves a timed-out statement alone without an explicit read opt-in (%s)', async (statement) => {
    const api = vi.fn<ApiCall>().mockResolvedValue(pending);
    const failed = expect(runSqlStatement('wh', statement, params, api)).rejects.toThrow(timeout);
    await Promise.all([failed, vi.advanceTimersByTimeAsync(40_000)]);
    expect(api).toHaveBeenCalledTimes(21);
    expect(api).toHaveBeenLastCalledWith('GET', path);
  });

  it.each([undefined, '', 123, '../other', 'other?x', 'a'.repeat(129)])(
    'refuses unsafe POST id %s before polling',
    async (statement_id) => {
      const api = vi.fn<ApiCall>().mockResolvedValue({ ...pending, statement_id });
      await expect(runRead(api)).rejects.toThrow(/statement ID/);
      expect(api).toHaveBeenCalledTimes(1);
    }
  );

  it('never follows or cancels a different statement returned by a poll', async () => {
    const api = withLastPoll({ ...pending, statement_id: 'different-id' });
    await Promise.all([expect(runRead(api)).rejects.toThrow(/statement ID/), vi.advanceTimersByTimeAsync(40_000)]);
    expect(api).toHaveBeenCalledTimes(21);
    expect(api).toHaveBeenLastCalledWith('GET', path);
  });

  it('propagates a failed GET without canceling', async () => {
    const api = vi.fn<ApiCall>().mockResolvedValueOnce(pending).mockRejectedValue(new Error('transport failed'));
    await Promise.all([expect(runRead(api)).rejects.toThrow('transport failed'), vi.advanceTimersByTimeAsync(2000)]);
    expect(api).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenLastCalledWith('GET', path);
  });

  it('never polls or cancels an asynchronous read', async () => {
    const api = vi.fn<ApiCall>().mockResolvedValue(pending);
    await expect(
      runSqlStatement('wh', read, params, api, { poll: false, cancelReadOnPollTimeout: true })
    ).resolves.toEqual([]);
    expect(api).toHaveBeenCalledTimes(1);
  });
});
