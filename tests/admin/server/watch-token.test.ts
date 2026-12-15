import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import {
  extractWatchCallerIdentity,
  readWatchTokenHeader,
  WATCH_TOKEN_HEADER,
  WATCH_TOKEN_TTL_MS,
  WatchTokenStore,
} from '@app/server/watch-token';

function makeReq(headers: Record<string, string> = {}): Request {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    lower[k.toLowerCase()] = v;
  }
  const partial: Partial<Request> = {
    headers: lower,
    header: ((name: string) => lower[name.toLowerCase()]) as Request['header'],
  };
  return partial as Request;
}

describe('WatchTokenStore', () => {
  it('derives a server-only HMAC key never leaked on the instance or in the token payload', () => {
    let nowMs = 1_765_000_000_000;
    const store = new WatchTokenStore({ now: () => nowMs });
    expect(Object.keys(store)).toEqual([]);
    expect(JSON.stringify(store)).toBe('{}');

    const req = makeReq({
      'x-forwarded-email': 'Alice@Example.com',
      'x-forwarded-access-token': 'secret-obo-token-value-123',
    });
    const token = store.mint(req, {
      runId: '9001001',
      scope: 'rejudge_status:1234567890123456:prod',
      verifiedUser: 'alice@example.com',
    });
    expect(typeof token).toBe('string');
    const [payloadB64, sigB64] = token!.split('.');
    expect(payloadB64).toBeTruthy();
    expect(sigB64).toBeTruthy();

    // Token payload must never contain raw email, raw access token, or HMAC secret.
    const rawJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    expect(rawJson).not.toContain('alice@example.com');
    expect(rawJson).not.toContain('secret-obo-token-value-123');
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['caller_hash', 'exp', 'iat', 'run_id', 'scope', 'v']);
    expect(parsed.v).toBe(1);
    expect(parsed.run_id).toBe('9001001');
    expect(parsed.scope).toBe('rejudge_status:1234567890123456:prod');
    expect(parsed.exp).toBe(nowMs + WATCH_TOKEN_TTL_MS);

    // Valid before 10 min expiry.
    nowMs += WATCH_TOKEN_TTL_MS - 1;
    const ok = store.verify(req, token!, {
      runId: '9001001',
      scope: 'rejudge_status:1234567890123456:prod',
    });
    expect(ok.status).toBe('valid');

    // Expired at exactly 10 min.
    nowMs += 1;
    const expired = store.verify(req, token!, {
      runId: '9001001',
      scope: 'rejudge_status:1234567890123456:prod',
    });
    expect(expired.status).toBe('expired');
  });

  it('binds tokens strictly to caller identity hash (email and access token), run_id, and scope', () => {
    const store = new WatchTokenStore({ now: () => 1_765_000_000_000 });
    const aliceReq = makeReq({
      'x-forwarded-email': 'alice@example.com',
      'x-forwarded-access-token': 'tok-alice-1',
    });
    const token = store.mint(aliceReq, {
      runId: '9001001',
      scope: 'changeset_run:1234567890123456:prod:chg-a',
      verifiedUser: 'alice@example.com',
    })!;

    // Different email -> invalid.
    const bobReq = makeReq({
      'x-forwarded-email': 'bob@example.com',
      'x-forwarded-access-token': 'tok-alice-1',
    });
    expect(
      store.verify(bobReq, token, { runId: '9001001', scope: 'changeset_run:1234567890123456:prod:chg-a' }).status
    ).toBe('invalid');

    // Different access token -> invalid.
    const rotatedReq = makeReq({
      'x-forwarded-email': 'alice@example.com',
      'x-forwarded-access-token': 'tok-other-2',
    });
    expect(
      store.verify(rotatedReq, token, { runId: '9001001', scope: 'changeset_run:1234567890123456:prod:chg-a' }).status
    ).toBe('invalid');

    // Missing caller identity headers -> invalid (fail closed).
    expect(
      store.verify(makeReq({}), token, { runId: '9001001', scope: 'changeset_run:1234567890123456:prod:chg-a' }).status
    ).toBe('invalid');

    // Wrong run_id -> invalid.
    expect(
      store.verify(aliceReq, token, { runId: '9001002', scope: 'changeset_run:1234567890123456:prod:chg-a' }).status
    ).toBe('invalid');

    // Wrong scope (different change set or different route) -> invalid.
    expect(
      store.verify(aliceReq, token, { runId: '9001001', scope: 'changeset_run:1234567890123456:prod:chg-b' }).status
    ).toBe('invalid');
    expect(
      store.verify(aliceReq, token, { runId: '9001001', scope: 'rejudge_status:1234567890123456:prod' }).status
    ).toBe('invalid');

    // Different server key (simulated restart) -> invalid.
    const restartedStore = new WatchTokenStore({ now: () => 1_765_000_000_000 });
    expect(
      restartedStore.verify(aliceReq, token, {
        runId: '9001001',
        scope: 'changeset_run:1234567890123456:prod:chg-a',
      }).status
    ).toBe('invalid');

    // Tampered payload or signature -> invalid.
    const [p, s] = token.split('.');
    expect(
      store.verify(aliceReq, `${p}.${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`, {
        runId: '9001001',
        scope: 'changeset_run:1234567890123456:prod:chg-a',
      }).status
    ).toBe('invalid');
    expect(
      store.verify(aliceReq, 'not-a-valid-token', {
        runId: '9001001',
        scope: 'changeset_run:1234567890123456:prod:chg-a',
      }).status
    ).toBe('invalid');
  });

  it('refuses email-only requests (no access token), missing headers, or email mismatch with OBO user', () => {
    const store = new WatchTokenStore({ now: () => 1_765_000_000_000 });
    expect(extractWatchCallerIdentity(makeReq({}))).toBeNull();
    expect(
      store.mint(makeReq({}), { runId: '1', scope: 'rejudge_status:1:prod', verifiedUser: 'alice@example.com' })
    ).toBeUndefined();

    // Email-only request without x-forwarded-access-token / Bearer -> refused (fail closed).
    const emailOnlyReq = makeReq({ 'x-forwarded-email': 'alice@example.com' });
    expect(extractWatchCallerIdentity(emailOnlyReq)).toBeNull();
    expect(
      store.mint(emailOnlyReq, { runId: '1', scope: 'rejudge_status:1:prod', verifiedUser: 'alice@example.com' })
    ).toBeUndefined();

    // Token minted with full email + access token cannot be verified by an email-only request.
    const validReq = makeReq({ 'x-forwarded-email': 'alice@example.com', 'x-forwarded-access-token': 'tok-1' });
    const minted = store.mint(validReq, {
      runId: '1',
      scope: 'rejudge_status:1:prod',
      verifiedUser: 'alice@example.com',
    })!;
    expect(minted).toBeTruthy();
    expect(store.verify(emailOnlyReq, minted, { runId: '1', scope: 'rejudge_status:1:prod' }).status).toBe('invalid');

    // Forwarded email disagrees with OBO SQL current_user() -> refuse to mint even with access token.
    const mismatchReq = makeReq({ 'x-forwarded-email': 'spoof@example.com', 'x-forwarded-access-token': 'tok-1' });
    expect(
      store.mint(mismatchReq, { runId: '1', scope: 'rejudge_status:1:prod', verifiedUser: 'alice@example.com' })
    ).toBeUndefined();

    // Header reading helper.
    expect(readWatchTokenHeader(makeReq({ [WATCH_TOKEN_HEADER]: '  abc.def  ' }))).toBe('abc.def');
    expect(readWatchTokenHeader(makeReq({ [WATCH_TOKEN_HEADER]: '   ' }))).toBeNull();
  });
});
