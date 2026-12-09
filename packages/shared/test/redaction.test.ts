import { describe, expect, it } from 'vitest';
import {
  redactSensitiveDestinationText,
  sanitizeEventPayloadForPublicView,
} from '../src/redaction.js';

describe('Secret redaction & public event payload sanitization', () => {
  it('redacts bare token, compound *Token/*Secret, header keys, jwt, and privateKeyPem while preserving operational token-count fields', () => {
    const paramsHash = 'a'.repeat(64);
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const input: Record<string, unknown> = {
      token: 'raw-bare-token-123',
      founderToken: 'opc_tok_founder_secret_0001',
      t0WorkerToken: 'opc_tok_worker_secret_0002',
      webhookSecret: 'whsec_super_secret_999',
      signingSecret: 'sigsec_super_secret_888',
      idToken: 'id-token-secret-777',
      accessToken: 'access-token-secret-666',
      refreshToken: 'refresh-token-secret-555',
      'x-api-key': 'x-header-api-key-444',
      xApiKey: 'camel-x-api-key-333',
      'set-cookie': 'sid=cookie-secret-222; HttpOnly',
      jwt: 'raw-jwt-value-111',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----',
      credentialRef: 'vault://ops/provider-acct-1',
      paramsHash,
      taskId: uuid,
      totalTokens: 1200,
      promptTokens: 800,
      completionTokens: 400,
      inputTokens: 750,
      outputTokens: 350,
      cachedTokens: 50,
      reasoningTokens: 100,
      maxTokens: 4096,
      tokenBudget: 10000,
      tokenCount: 1200,
      tokenUsage: { promptTokens: 800, completionTokens: 400, totalTokens: 1200 },
      tokensUsed: 900,
      tokenEstimate: 1100,
      nullSecret: null,
      founder_token: 'snake_founder_secret',
      webhook_secret: 'snake_webhook_secret',
    };

    const sanitized = sanitizeEventPayloadForPublicView(input);

    for (const secretKey of [
      'token',
      'founderToken',
      't0WorkerToken',
      'webhookSecret',
      'signingSecret',
      'idToken',
      'accessToken',
      'refreshToken',
      'x-api-key',
      'xApiKey',
      'set-cookie',
      'jwt',
      'privateKeyPem',
      'founder_token',
      'webhook_secret',
    ]) {
      expect(sanitized[secretKey], `expected ${secretKey} to be redacted`).toBe('[REDACTED]');
    }

    // Null secret values stay null rather than becoming "[REDACTED]"
    expect(sanitized['nullSecret']).toBeNull();

    // Non-secret operational fields, hashes, refs, and UUIDs MUST be preserved
    expect(sanitized['credentialRef']).toBe('vault://ops/provider-acct-1');
    expect(sanitized['paramsHash']).toBe(paramsHash);
    expect(sanitized['taskId']).toBe(uuid);
    expect(sanitized['totalTokens']).toBe(1200);
    expect(sanitized['promptTokens']).toBe(800);
    expect(sanitized['completionTokens']).toBe(400);
    expect(sanitized['inputTokens']).toBe(750);
    expect(sanitized['outputTokens']).toBe(350);
    expect(sanitized['cachedTokens']).toBe(50);
    expect(sanitized['reasoningTokens']).toBe(100);
    expect(sanitized['maxTokens']).toBe(4096);
    expect(sanitized['tokenBudget']).toBe(10000);
    expect(sanitized['tokenCount']).toBe(1200);
    expect(sanitized['tokenUsage']).toEqual({
      promptTokens: 800,
      completionTokens: 400,
      totalTokens: 1200,
    });
    expect(sanitized['tokensUsed']).toBe(900);
    expect(sanitized['tokenEstimate']).toBe(1100);
  });

  it('redacts Authorization Basic/Bearer, colon-delimited inline secrets, standalone JWTs, PEM private keys, and vendor tokens without corrupting tokens: 123 or UUIDs', () => {
    const sampleJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const samplePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestsecretkeybodyline1',
      'MIIEowIBAAKCAQEAtestsecretkeybodyline2',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const sampleGhp = 'ghp_1234567890abcdefghijklmnop';
    const sampleGho = 'gho_abcdefghijklmnop1234567890';
    const sampleSlackBot = 'xoxb-1234567890-1234567890-abcdef1234';
    const sampleSlackUser = 'xoxp-9876543210-9876543210-zyxwvu9876';
    const sampleAws = 'AKIAIOSFODNN7EXAMPLE';
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const paramsHash = '0123456789abcdef'.repeat(4);

    const sanitized = sanitizeEventPayloadForPublicView({
      basicHeader: 'Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==',
      bearerHeader: 'Authorization: Bearer bearer-secret-token-xyz',
      inlineColon:
        'api_key: key_live_999, password: "my secret pass", secret: top_secret_1, token: tok_abc_123, tokens: 123',
      jwtNote: `received jwt ${sampleJwt} for ${uuid}`,
      pemNote: `loaded key:\n${samplePem}\ndone`,
      vendorNote: `tokens: 42 | ${sampleGhp} ${sampleGho} ${sampleSlackBot} ${sampleSlackUser} ${sampleAws}`,
      paramsHash,
      uuid,
    });

    expect(sanitized['basicHeader']).toBe('Authorization: Basic [REDACTED]');
    expect(sanitized['bearerHeader']).toBe('Authorization: Bearer [REDACTED]');
    expect(sanitized['inlineColon']).toBe(
      'api_key: [REDACTED], password: [REDACTED], secret: [REDACTED], token: [REDACTED], tokens: 123',
    );
    expect(sanitized['jwtNote']).toBe(`received jwt [REDACTED] for ${uuid}`);
    expect(sanitized['pemNote']).toBe('loaded key:\n[REDACTED]\ndone');
    expect(sanitized['vendorNote']).toBe(
      'tokens: 42 | [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]',
    );
    expect(sanitized['paramsHash']).toBe(paramsHash);
    expect(sanitized['uuid']).toBe(uuid);

    const serialized = JSON.stringify(sanitized);
    for (const secret of [
      'dXNlcjpzdXBlcnNlY3JldA==',
      'bearer-secret-token-xyz',
      'key_live_999',
      'my secret pass',
      'top_secret_1',
      'tok_abc_123',
      sampleJwt,
      'MIIEowIBAAKCAQEAtestsecretkeybodyline1',
      sampleGhp,
      sampleGho,
      sampleSlackBot,
      sampleSlackUser,
      sampleAws,
    ]) {
      expect(serialized, `must not leak ${secret}`).not.toContain(secret);
    }
  });

  it('redacts repeated URL/standalone hex secrets deterministically without stateful regex lastIndex drift while preserving UUIDs', () => {
    const hex1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';
    const hex2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3';
    const uuid = '550e8400-e29b-41d4-a716-446655440000';

    // Run repeated calls to confirm zero stateless .test() lastIndex alternation
    for (let i = 0; i < 4; i++) {
      expect(redactSensitiveDestinationText(`webhook:${uuid}:${hex1}:backup:${hex2}`)).toBe(
        `webhook:${uuid}:[REDACTED]:backup:[REDACTED]`,
      );
      expect(redactSensitiveDestinationText(`https://hooks.example.test/tok_${hex1}`)).toBe(
        'https://hooks.example.test',
      );
      expect(
        redactSensitiveDestinationText(`https://tok_${hex2}.hooks.example.test/callback`),
      ).toBe('[redacted-url]');
      expect(
        redactSensitiveDestinationText(
          `https://hooks.example.test/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456`,
        ),
      ).toBe('https://hooks.example.test');
    }
  });

  it('redacts full multi-value Authorization (Digest/Bearer/Proxy-Authorization), Cookie, and Set-Cookie headers in free text and serialized JSON while preserving subsequent lines and non-secret siblings (F-003)', () => {
    const input: Record<string, unknown> = {
      digestLine:
        'Authorization: Digest username="alice", realm="opc", nonce="n1", uri="/api", response="deadbeef1234567890"',
      digestNoColon:
        'failed upstream Authorization Digest username="bob", realm="opc", nonce="n2", response="cafebabe0987654321" on retry',
      multilineBearer: 'Authorization: Bearer tok_abc123\nX-Trace-Id: trace-999',
      multilineHttpDump: [
        'GET /api/tasks HTTP/1.1',
        'Host: api.example.test',
        'Authorization: Digest username="carol", realm="opc", nonce="n3", response="1122334455667788"',
        'Cookie: session_id=s1_secret; auth_token=s2_secret; csrf=s3_secret',
        'Set-Cookie: sid=abc_secret; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; HttpOnly; SameSite=Strict; extra=xyz_secret',
        'Proxy-Authorization: Basic dXNlcjpwYXNz',
        'X-Trace-Id: trace-dump-777',
      ].join('\r\n'),
      cookieLine: 'Cookie: session_id=s1_secret; auth_token=s2_secret; csrf=s3_secret',
      cookieWithJsonPrefs: 'Cookie: prefs={"theme":"dark"}; sid=json_cookie_secret_999',
      setCookieLine:
        'Set-Cookie: sid=abc_secret; Path=/; HttpOnly; SameSite=Strict; extra=xyz_secret',
      proxyBasicLine: 'Proxy-Authorization: Basic dXNlcjpwYXNz',
      proxyDigestLine:
        'Proxy-Authorization: Digest username="dave", realm="proxy", nonce="p1", response="feedface99887766"',
      customAuthLine:
        'Authorization: AWS4-HMAC-SHA256 Credential=AKIA1234567890ABCDEF/20261209/us-east-1/s3/aws4_request, Signature=99887766aabbccdd',
      embeddedJsonHeaders:
        '{"header":"Authorization: Digest username=\\"eve\\", realm=\\"opc\\", response=\\"eeff00112233\\"","cookieLine":"Cookie: a=secret_a; b=secret_b","X-Trace-Id":"trace-json-1"}',
      jsonKeyHeaders:
        '{"Authorization":"Digest username=\\"frank\\", auth=\\"secret_f\\", response=\\"ff001122\\"","Cookie":"sid=sec_j1; auth=sec_j2","Set-Cookie":"sid=sec_j3; HttpOnly","Proxy-Authorization":"Basic cHJveHk6c2VjcmV0","X-Trace-Id":"trace-json-2"}',
      'proxy-authorization': 'Basic b2JqZWN0S2V5U2VjcmV0',
      proxyAuthorization: 'Digest username="obj", response="obj_secret"',
      http2LowercaseDump:
        'authorization: digest username="h2_user", nonce="h2_nonce", response="h2_resp_secret"\ncookie: s1=h2_c1; s2=h2_c2\nset-cookie: sid=h2_sc1; HttpOnly; aux=h2_sc2\nproxy-authorization: api-key h2_proxy_key\nx-trace-id: trace-h2-ok',
      emptyHeaderFollowedByTrace: 'Authorization:\nX-Trace-Id: trace-empty-ok',
      tokensNote: 'tokens: 123',
      paramsHash: 'f'.repeat(64),
      uuid: '550e8400-e29b-41d4-a716-446655440000',
    };

    const sanitized = sanitizeEventPayloadForPublicView(input);
    // Verify idempotency (readEvents() + formatSseFrame() both invoke sanitizeEventPayloadForPublicView)
    const sanitizedTwice = sanitizeEventPayloadForPublicView(sanitized);
    expect(sanitizedTwice).toEqual(sanitized);

    expect(sanitized['digestLine']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['digestNoColon']).toBe('failed upstream Authorization Digest [REDACTED] on retry');
    expect(sanitized['multilineBearer']).toBe(
      'Authorization: Bearer [REDACTED]\nX-Trace-Id: trace-999',
    );
    expect(sanitized['multilineHttpDump']).toBe(
      [
        'GET /api/tasks HTTP/1.1',
        'Host: api.example.test',
        'Authorization: Digest [REDACTED]',
        'Cookie: [REDACTED]',
        'Set-Cookie: [REDACTED]',
        'Proxy-Authorization: Basic [REDACTED]',
        'X-Trace-Id: trace-dump-777',
      ].join('\r\n'),
    );
    expect(sanitized['cookieLine']).toBe('Cookie: [REDACTED]');
    expect(sanitized['cookieWithJsonPrefs']).toBe('Cookie: [REDACTED]');
    expect(sanitized['setCookieLine']).toBe('Set-Cookie: [REDACTED]');
    expect(sanitized['proxyBasicLine']).toBe('Proxy-Authorization: Basic [REDACTED]');
    expect(sanitized['proxyDigestLine']).toBe('Proxy-Authorization: Digest [REDACTED]');
    expect(sanitized['customAuthLine']).toBe('Authorization: [REDACTED]');
    expect(sanitized['embeddedJsonHeaders']).toBe(
      '{"header":"Authorization: Digest [REDACTED]","cookieLine":"Cookie: [REDACTED]","X-Trace-Id":"trace-json-1"}',
    );
    expect(sanitized['jsonKeyHeaders']).toBe(
      '{"Authorization":[REDACTED],"Cookie":[REDACTED],"Set-Cookie":[REDACTED],"Proxy-Authorization":[REDACTED],"X-Trace-Id":"trace-json-2"}',
    );
    expect(sanitized['proxy-authorization']).toBe('[REDACTED]');
    expect(sanitized['proxyAuthorization']).toBe('[REDACTED]');
    expect(sanitized['http2LowercaseDump']).toBe(
      'authorization: digest [REDACTED]\ncookie: [REDACTED]\nset-cookie: [REDACTED]\nproxy-authorization: api-key [REDACTED]\nx-trace-id: trace-h2-ok',
    );
    expect(sanitized['emptyHeaderFollowedByTrace']).toBe(
      'Authorization:\nX-Trace-Id: trace-empty-ok',
    );
    expect(sanitized['tokensNote']).toBe('tokens: 123');
    expect(sanitized['paramsHash']).toBe('f'.repeat(64));
    expect(sanitized['uuid']).toBe('550e8400-e29b-41d4-a716-446655440000');

    const serialized = JSON.stringify(sanitized);
    for (const leaked of [
      'alice',
      'n1',
      'deadbeef1234567890',
      'bob',
      'cafebabe0987654321',
      'tok_abc123',
      'carol',
      '1122334455667788',
      's1_secret',
      's2_secret',
      's3_secret',
      'json_cookie_secret_999',
      'abc_secret',
      'xyz_secret',
      'dXNlcjpwYXNz',
      'dave',
      'feedface99887766',
      'AKIA1234567890ABCDEF',
      '99887766aabbccdd',
      'eve',
      'eeff00112233',
      'secret_a',
      'secret_b',
      'frank',
      'secret_f',
      'ff001122',
      'sec_j1',
      'sec_j2',
      'sec_j3',
      'cHJveHk6c2VjcmV0',
      'b2JqZWN0S2V5U2VjcmV0',
      'obj_secret',
      'h2_user',
      'h2_nonce',
      'h2_resp_secret',
      'h2_c1',
      'h2_c2',
      'h2_sc1',
      'h2_sc2',
      'h2_proxy_key',
    ]) {
      expect(serialized, `must not leak ${leaked}`).not.toContain(leaked);
    }
  });

  it('tracks quoted parameter state and escapes so ] or } inside quoted Digest/Proxy-Authorization/Cookie values never truncate redaction (Round-2 F-003)', () => {
    const paramsHash = 'e'.repeat(64);
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const input: Record<string, unknown> = {
      plainDigestBrackets:
        'Authorization: Digest username="a]b", realm="foo}bar", nonce="n-plain-1", response="deadbeefplain1"',
      plainDigestEscapedQuoteAndBracket:
        'Authorization: Digest realm="foo], \\"bar\\": 1", nonce="n-esc-2", response="deadbeefesc2"',
      plainDigestLeadingBracket:
        'Authorization: Digest realm="]lead-bracket", opaque="}lead-brace", nonce="n-lead-2b", response="deadbeeflead2b"',
      plainDigestSingleQuoted:
        "Authorization: Digest realm=', \"bar\": 1', opaque='x]y}z', nonce='n-sq-2c', response='deadbeefsq2c'",
      multilineDigestBrackets:
        'Authorization: Digest username="m]u", realm="m}r", nonce="n-ml-1", response="deadbeefml1"\nX-Trace-Id: safe-line-2',
      jsonEmbeddedDigest:
        '{"diagnostic":"Authorization: Digest realm=\\"a]b}c\\", nonce=\\"n-json-3\\", response=\\"deadbeefjson3\\"","safe":"keep-me"}',
      jsonEmbeddedDoubleEscapedQuoteDigest:
        '{"diagnostic":"Authorization: Digest realm=\\"foo], \\\\\\"bar]baz\\\\\\": 1\\", nonce=\\"n-json-esc-3b\\", response=\\"deadbeefjsonesc3b\\"","safe":"keep-esc"}',
      jsonEmbeddedUnclosedEscapedQuoteDigest:
        '{"diagnostic":"Authorization: Digest realm=\\"unclosed]val, nonce=n-unclosed-3c","safe":"keep-unclosed"}',
      singleQuotedEscapedDigest:
        "{'diagnostic':'Authorization: Digest realm=\\'sq]e}1\\', nonce=\\'n-sqe-3d\\', response=\\'deadbeefsqe3d\\'','safe':'keep-sqe'}",
      jsonKeyHeadersWithBrackets:
        '{"Authorization":"Digest realm=\\"jk]1}2\\", nonce=\\"n-jk-1\\", response=\\"deadbeefjk1\\"","Cookie":"sid=\\"jk]c1\\"; csrf=\\"jk}c2\\"","safe":"keep-jk"}',
      bracketWrappedJsonDigest:
        '["Authorization: Digest realm=\\"b]c\\", response=\\"deadbeefarr4\\""]',
      proxyDigestBrackets:
        'Proxy-Authorization: Digest username="p]user", realm="p}realm", nonce="n-proxy-6", response="deadbeefproxy6"',
      noColonDigestBrackets:
        'Authorization Digest realm="a]b}c", nonce="n5", response="deadbeef5"',
      noColonProxyDigestBrackets:
        'Proxy-Authorization Digest realm="px]y}z", nonce="n5proxy", response="deadbeef5proxy"',
      noColonDigestJsonEmbedded:
        '{"diagnostic":"Authorization Digest realm=\\"j]k}l\\", nonce=\\"n5json\\", response=\\"deadbeef5json\\"","safe":"keep-nocolon"}',
      cookieQuotedBrackets: 'Cookie: sid="a]b"; csrf="c}d"',
      cookieJsonEmbeddedBrackets:
        '{"cookieLine":"Cookie: sid=\\"cj]1\\"; csrf=\\"cj}2\\"","safe":"keep-cookie"}',
      cookieJsonPrefsWithBraceInString:
        'Cookie: prefs={"theme":"dark}1"}; sid="cookie_after_brace_secret"',
      plainDigestCommaColon:
        'Authorization: Digest realm="foo, ", nonce=":bar", response="deadbeef1234"',
      plainDigestLeadingCommaColon:
        'Authorization: Digest realm=", ", nonce=":bar2", response="deadbeef4321"',
      plainDigestMultilineCommaColon:
        'Authorization: Digest realm="a, ", uri="/x", nonce=":n1", response="cafebabe9999"\nX-Safe: ok',
      singleQuotedDigestCommaColon:
        "{'auth': 'Authorization: Digest realm=\"foo, \", nonce=\":bar\", response=\"deadbeef5678\"', 'safe': 'ok'}",
      jsonEmbeddedDigestCommaColon:
        '{"diagnostic":"Upstream: Authorization: Digest realm=\\"foo, \\", nonce=\\":bar\\", response=\\"deadbeef9999\\"","safe":"keep-me"}',
      plainUnquotedBasicWithBrace: 'Authorization: Basic dXNlcjpwYXNz}extra',
      braceEnclosedBasic: '{Authorization: Basic dXNlcjpwYXNz}',
      plainDigestAfterApostrophe:
        "User's request: Authorization: Digest realm='ap-realm', nonce='n-ap-1', response='deadbeefap1'",
      foldedPlainDigest:
        'Authorization: Digest realm="fold-realm",\r\n  nonce="n-fold-1",\r\n\tresponse="deadbeeffold1"\r\nX-Trace-Id: safe-after-fold',
      foldedDigestPunctuationAndBlankLine:
        'Authorization: Digest realm="fold]r1",\r\n  opaque="fold}r2, :k",\r\n  nonce="n-fold-punct",\r\n  response="deadbeefpunct"\r\n\r\nSafe paragraph after blank line',
      foldedDigestWhitespaceBlankLine:
        'Authorization: Digest realm="fold-ws-1",\n  nonce="n-fold-ws",\n  response="deadbeefws"\n   \nSafe after ws blank',
      foldedCookie:
        'Cookie: sid="a]b";\n  csrf="c}d"; token=foldsecret\nX-Safe-After-Cookie: keep',
      foldedCookieJsonPrefs:
        'Cookie: prefs={"theme":\n  "dark"\n  }; sid=fold_json_cookie_secret\nX-Safe-Json-Cookie: keep',
      foldedJsonEmbeddedDigest:
        '{"h":"Authorization: Digest realm=\\"a\\",\n  nonce=\\"n-jfold\\",\n  response=\\"deadbeefjfold\\"","safe":"keep-jfold"}',
      foldedQuotedLiteral: 'Authorization: "part1\n  part2-secret"\nX-Safe: keep',
      foldedProxyDigest:
        'Proxy-Authorization: Digest realm="pfold",\r\n  nonce="n-pfold",\r\n\tresponse="deadbeefpfold"\r\nX-Proxy-Safe: keep-proxy',
      foldedSetCookie:
        'Set-Cookie: sid=sc_fold_1;\r\n  Path=/; HttpOnly;\r\n  extra=sc_fold_2\r\nX-After-SetCookie: keep-sc',
      foldedNoColonDigest:
        'Authorization Digest realm="nc-fold",\r\n  nonce="n-ncfold",\r\n\tresponse="deadbeefncfold"\r\nX-Safe-NoColon: keep-nc',
      foldedBraceSiblingKey: '{Authorization: Bearer fold_brace_tok\n  "safe": "keep-brace"}',
      prettyPrintedJsonAuth:
        '{\n  "auth": "Authorization: Bearer pretty_tok_secret",\n  "safe": "keep-pretty"\n}',
      foldedDigestWhitespaceContinuation:
        'Authorization: Digest realm="a",\r\n   \r\n  nonce="n-ws-fold", response="deadbeefwsfold"\r\nX-Safe: keep-ws',
      foldedCookieWhitespaceContinuation:
        'Cookie: sid="a";\n\t \n  csrf="c-ws-fold"; token=tokwsfold\nX-Safe-Cookie: keep-cookie-ws',
      foldedDigestTrueBlankBeforeIndentedBody:
        'Authorization: Digest realm="a",\r\n\r\n  indented body text',
      foldedDigestWhitespaceBeforeNonIndentedHeader:
        'Authorization: Digest realm="a",\r\n   \r\nX-Safe: keep-after-ws',
      foldedJsonDigestWhitespaceContinuation:
        '{"h":"Authorization: Digest realm=\\"a\\",\n  \n  nonce=\\"n-jws\\", response=\\"deadbeefjws\\"","safe":"keep-jws"}',
      foldedDigestMultiWhitespaceContinuation:
        'Authorization: Digest realm="multi-ws",\r\n   \r\n\t \r\n  nonce="n-mws-fold", response="deadbeefmwsfold"\r\nX-Safe-Multi-Ws: keep-mws',
      foldedDigestWhitespaceThenTrueBlankBeforeBody:
        'Authorization: Digest realm="ws-then-blank",\r\n   \r\n\r\n  indented body after ws-blank',
      foldedNoColonDigestWhitespaceContinuation:
        'Authorization Digest realm="nc-ws",\r\n   \r\n  nonce="n-ncws", response="deadbeefncws"\r\nX-Safe-NoColon-Ws: keep-ncws',
      foldedQuotedLiteralWhitespaceContinuation:
        'Authorization: "qws-part1\n   \n  qws-part2-secret"\nX-Safe-Qws: keep-qws',
      foldedBraceWhitespaceBeforeSiblingKey:
        '{Authorization: Bearer ws_brace_tok\n   \n  "safe": "keep-ws-brace"}',
      jsonEscapedFoldedDigestAfterHeader: JSON.stringify({
        raw: 'X-Request-Id: req-1\r\nAuthorization: Digest realm="a",\r\n  \r\n  nonce="secret-fold-1"\r\nX-Trace-Id: keep-trace-1\r\n\r\nBody payload',
      }),
      jsonEscapedFoldedDigestAtStart: JSON.stringify({
        raw: 'Authorization: Digest realm="start-realm-1",\r\n  \r\n  nonce="secret-start-fold"\r\nX-Trace-Id: keep-start-1\r\n\r\nStart body',
      }),
      jsonEscapedFoldedDigestTabAndWs: JSON.stringify({
        raw: 'Authorization: Digest realm="b",\n\tnonce="secret-tab"\n   \n  opaque="secret-after-ws"\nX-Trace-Id: keep-2\n\nBody-2',
      }),
      jsonEscapedCookieAfterNewline: JSON.stringify({
        raw: 'X-Request-Id: req-cookie\nCookie: sid="c-fold-1";\n  \n\tcsrf="c-fold-2"\nX-Trace-Id: keep-cookie\n\nBody-cookie',
      }),
      jsonEscapedProxyAndSetCookie: JSON.stringify({
        raw: 'Host: api.example.test\r\nProxy-Authorization: Digest realm="proxy-esc-realm",\r\n  \r\n\tnonce="p-esc-sec"\r\nSet-Cookie: sid=sc-esc-1;\r\n  extra=sc-esc-2\r\nX-Trace-Id: keep-proxy-sc\r\n\r\nMulti body',
      }),
      jsonEscapedTabDiscoveredDigest: JSON.stringify({
        raw: 'X-Request-Id: req-tab\tAuthorization: Digest realm="tab-disc-realm",\n\tnonce="tab-disc-sec"\nX-Trace-Id: keep-tab-disc',
      }),
      jsonDoubledBackslashCookieDiscovery: JSON.stringify({
        raw: 'prefix\\nCookie: c=1',
      }),
      jsonDoubledBackslashBearerTermination: JSON.stringify({
        raw: 'Authorization: Bearer tok-dbl\\npart2-dbl-sec\nX-Trace-Id: keep-dbl',
      }),
      jsonTripleBackslashCookieDiscovery: JSON.stringify({
        raw: 'prefix\\\nCookie: sid=triple-disc-sec\nX-Trace-Id: keep-triple-disc',
      }),
      jsonTripleBackslashBearerTermination: JSON.stringify({
        raw: 'Authorization: Bearer tok-triple-term\\\nX-Trace-Id: keep-triple-term',
      }),
      jsonClosingQuoteOnIndentedLine: JSON.stringify({
        raw: 'Authorization: Bearer tok-indent-close\n  ',
      }),
      jsonInnerSingleQuoteUnclosedBeforeNewline: JSON.stringify({
        raw: "Authorization: 'unclosed-inner-sec\nX-Trace-Id: keep-inner-1",
      }),
      jsonInnerSingleQuoteUnclosedAtEnd: JSON.stringify({
        raw: "Authorization: 'unclosed-eof-sec",
      }),
      jsonInnerSingleQuoteFolded: JSON.stringify({
        raw: "Authorization: 'folded-inner-1\n  \n  folded-inner-2'\nX-Trace-Id: keep-inner-2",
      }),
      standaloneQuotedLiteralWithEscapedNewline:
        '{Authorization: "Bearer standalone-esc\\npart2-standalone-sec"}',
      jsonEscapedWsBeforeNonIndentedHeader: JSON.stringify({
        raw: 'Authorization: Digest realm="esc-ws-end-realm",\r\n   \r\nX-Trace-Id: keep-esc-ws-end',
      }),
      jsonEscapedTrueBlankBeforeIndentedBody: JSON.stringify({
        raw: 'Authorization: Digest realm="esc-blank-body-realm",\r\n\r\n  indented body text',
      }),
      jsonEscapedFoldedColonlessDigestAfterHeader: JSON.stringify({
        raw: 'X-Request-Id: req-noc-1\r\nAuthorization Digest realm="ops\\"a",\r\n  \r\n  nonce="sec-noc-1",\r\n\tresponse="sec-noc-2",\r\n  qop=auth\r\nX-Trace-Id: keep-noc\r\n\r\nBody-noc',
      }),
      jsonEscapedFoldedColonlessDigestAtStart: JSON.stringify({
        raw: 'Authorization Digest realm="start-noc\\"b",\r\n  \r\n  nonce="sec-noc-start-1",\r\n\tresponse="sec-noc-start-2",\r\n  qop=auth\r\nX-Trace-Id: keep-noc-start\r\n\r\nBody-noc-start',
      }),
      jsonEscapedFoldedColonlessProxyDigest: JSON.stringify({
        raw: 'Host: proxy.example.test\nProxy-Authorization Digest realm="proxy-noc-realm",\n  \n  nonce="proxy-noc-sec",\n\tresponse="proxy-noc-resp"\nX-Trace-Id: keep-proxy-noc\n\nBody-proxy-noc',
      }),
      jsonDoubledBackslashColonlessDigestDiscovery: JSON.stringify({
        raw: 'prefix\\nAuthorization Digest realm="dbl-disc-keep", nonce="dbl-disc-keep-n"',
      }),
      jsonDoubledBackslashColonlessDigestUnquotedTermination: JSON.stringify({
        raw: 'Authorization Digest realm="ops\\\\", algorithm=MD5\\npart-dbl-noc-sec\r\nX-Trace-Id: keep-dbl-noc',
      }),
      jsonEscapedSingleQuotedColonlessDigest: JSON.stringify({
        raw: "Authorization Digest realm='ops\\'sq', nonce='sq-noc-sec'\nX-Trace-Id: keep-sq-noc",
      }),
      totalTokens: 2048,
      prompt_tokens: 1024,
      paramsHash,
      uuid,
    };

    const sanitized = sanitizeEventPayloadForPublicView(input);
    // Verify idempotency across repeated sanitization passes
    expect(sanitizeEventPayloadForPublicView(sanitized)).toEqual(sanitized);

    expect(sanitized['plainDigestBrackets']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['plainDigestEscapedQuoteAndBracket']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['plainDigestLeadingBracket']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['plainDigestSingleQuoted']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['multilineDigestBrackets']).toBe(
      'Authorization: Digest [REDACTED]\nX-Trace-Id: safe-line-2',
    );
    expect(sanitized['jsonEmbeddedDigest']).toBe(
      '{"diagnostic":"Authorization: Digest [REDACTED]","safe":"keep-me"}',
    );
    expect(sanitized['jsonEmbeddedDoubleEscapedQuoteDigest']).toBe(
      '{"diagnostic":"Authorization: Digest [REDACTED]","safe":"keep-esc"}',
    );
    expect(sanitized['jsonEmbeddedUnclosedEscapedQuoteDigest']).toBe(
      '{"diagnostic":"Authorization: Digest [REDACTED]","safe":"keep-unclosed"}',
    );
    expect(sanitized['singleQuotedEscapedDigest']).toBe(
      "{'diagnostic':'Authorization: Digest [REDACTED]','safe':'keep-sqe'}",
    );
    expect(sanitized['jsonKeyHeadersWithBrackets']).toBe(
      '{"Authorization":[REDACTED],"Cookie":[REDACTED],"safe":"keep-jk"}',
    );
    expect(sanitized['bracketWrappedJsonDigest']).toBe('["Authorization: Digest [REDACTED]"]');
    expect(sanitized['proxyDigestBrackets']).toBe('Proxy-Authorization: Digest [REDACTED]');
    expect(sanitized['noColonDigestBrackets']).toBe('Authorization Digest [REDACTED]');
    expect(sanitized['noColonProxyDigestBrackets']).toBe('Proxy-Authorization Digest [REDACTED]');
    expect(sanitized['noColonDigestJsonEmbedded']).toBe(
      '{"diagnostic":"Authorization Digest [REDACTED]","safe":"keep-nocolon"}',
    );
    expect(sanitized['cookieQuotedBrackets']).toBe('Cookie: [REDACTED]');
    expect(sanitized['cookieJsonEmbeddedBrackets']).toBe(
      '{"cookieLine":"Cookie: [REDACTED]","safe":"keep-cookie"}',
    );
    expect(sanitized['cookieJsonPrefsWithBraceInString']).toBe('Cookie: [REDACTED]');
    expect(sanitized['plainDigestCommaColon']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['plainDigestLeadingCommaColon']).toBe('Authorization: Digest [REDACTED]');
    expect(sanitized['plainDigestMultilineCommaColon']).toBe(
      'Authorization: Digest [REDACTED]\nX-Safe: ok',
    );
    expect(sanitized['singleQuotedDigestCommaColon']).toBe(
      "{'auth': 'Authorization: Digest [REDACTED]', 'safe': 'ok'}",
    );
    expect(sanitized['jsonEmbeddedDigestCommaColon']).toBe(
      '{"diagnostic":"Upstream: Authorization: Digest [REDACTED]","safe":"keep-me"}',
    );
    expect(sanitized['plainUnquotedBasicWithBrace']).toBe('Authorization: Basic [REDACTED]');
    expect(sanitized['braceEnclosedBasic']).toBe('{Authorization: Basic [REDACTED]}');
    expect(sanitized['plainDigestAfterApostrophe']).toBe(
      "User's request: Authorization: Digest [REDACTED]",
    );
    expect(sanitized['foldedPlainDigest']).toBe(
      'Authorization: Digest [REDACTED]\r\nX-Trace-Id: safe-after-fold',
    );
    expect(sanitized['foldedDigestPunctuationAndBlankLine']).toBe(
      'Authorization: Digest [REDACTED]\r\n\r\nSafe paragraph after blank line',
    );
    expect(sanitized['foldedDigestWhitespaceBlankLine']).toBe(
      'Authorization: Digest [REDACTED]\n   \nSafe after ws blank',
    );
    expect(sanitized['foldedCookie']).toBe('Cookie: [REDACTED]\nX-Safe-After-Cookie: keep');
    expect(sanitized['foldedCookieJsonPrefs']).toBe(
      'Cookie: [REDACTED]\nX-Safe-Json-Cookie: keep',
    );
    expect(sanitized['foldedJsonEmbeddedDigest']).toBe(
      '{"h":"Authorization: Digest [REDACTED]","safe":"keep-jfold"}',
    );
    expect(sanitized['foldedQuotedLiteral']).toBe('Authorization: [REDACTED]\nX-Safe: keep');
    expect(sanitized['foldedProxyDigest']).toBe(
      'Proxy-Authorization: Digest [REDACTED]\r\nX-Proxy-Safe: keep-proxy',
    );
    expect(sanitized['foldedSetCookie']).toBe(
      'Set-Cookie: [REDACTED]\r\nX-After-SetCookie: keep-sc',
    );
    expect(sanitized['foldedNoColonDigest']).toBe(
      'Authorization Digest [REDACTED]\r\nX-Safe-NoColon: keep-nc',
    );
    expect(sanitized['foldedBraceSiblingKey']).toBe(
      '{Authorization: Bearer [REDACTED]\n  "safe": "keep-brace"}',
    );
    expect(sanitized['prettyPrintedJsonAuth']).toBe(
      '{\n  "auth": "Authorization: Bearer [REDACTED]",\n  "safe": "keep-pretty"\n}',
    );
    expect(sanitized['foldedDigestWhitespaceContinuation']).toBe(
      'Authorization: Digest [REDACTED]\r\nX-Safe: keep-ws',
    );
    expect(sanitized['foldedCookieWhitespaceContinuation']).toBe(
      'Cookie: [REDACTED]\nX-Safe-Cookie: keep-cookie-ws',
    );
    expect(sanitized['foldedDigestTrueBlankBeforeIndentedBody']).toBe(
      'Authorization: Digest [REDACTED]\r\n\r\n  indented body text',
    );
    expect(sanitized['foldedDigestWhitespaceBeforeNonIndentedHeader']).toBe(
      'Authorization: Digest [REDACTED]\r\n   \r\nX-Safe: keep-after-ws',
    );
    expect(sanitized['foldedJsonDigestWhitespaceContinuation']).toBe(
      '{"h":"Authorization: Digest [REDACTED]","safe":"keep-jws"}',
    );
    expect(sanitized['foldedDigestMultiWhitespaceContinuation']).toBe(
      'Authorization: Digest [REDACTED]\r\nX-Safe-Multi-Ws: keep-mws',
    );
    expect(sanitized['foldedDigestWhitespaceThenTrueBlankBeforeBody']).toBe(
      'Authorization: Digest [REDACTED]\r\n   \r\n\r\n  indented body after ws-blank',
    );
    expect(sanitized['foldedNoColonDigestWhitespaceContinuation']).toBe(
      'Authorization Digest [REDACTED]\r\nX-Safe-NoColon-Ws: keep-ncws',
    );
    expect(sanitized['foldedQuotedLiteralWhitespaceContinuation']).toBe(
      'Authorization: [REDACTED]\nX-Safe-Qws: keep-qws',
    );
    expect(sanitized['foldedBraceWhitespaceBeforeSiblingKey']).toBe(
      '{Authorization: Bearer [REDACTED]\n   \n  "safe": "keep-ws-brace"}',
    );
    expect(
      (JSON.parse(sanitized['jsonEscapedFoldedDigestAfterHeader'] as string) as { raw: string })
        .raw,
    ).toBe(
      'X-Request-Id: req-1\r\nAuthorization: Digest [REDACTED]\r\nX-Trace-Id: keep-trace-1\r\n\r\nBody payload',
    );
    expect(
      (JSON.parse(sanitized['jsonEscapedFoldedDigestAtStart'] as string) as { raw: string }).raw,
    ).toBe('Authorization: Digest [REDACTED]\r\nX-Trace-Id: keep-start-1\r\n\r\nStart body');
    expect(
      (JSON.parse(sanitized['jsonEscapedFoldedDigestTabAndWs'] as string) as { raw: string }).raw,
    ).toBe('Authorization: Digest [REDACTED]\nX-Trace-Id: keep-2\n\nBody-2');
    expect(
      (JSON.parse(sanitized['jsonEscapedCookieAfterNewline'] as string) as { raw: string }).raw,
    ).toBe('X-Request-Id: req-cookie\nCookie: [REDACTED]\nX-Trace-Id: keep-cookie\n\nBody-cookie');
    expect(
      (JSON.parse(sanitized['jsonEscapedProxyAndSetCookie'] as string) as { raw: string }).raw,
    ).toBe(
      'Host: api.example.test\r\nProxy-Authorization: Digest [REDACTED]\r\nSet-Cookie: [REDACTED]\r\nX-Trace-Id: keep-proxy-sc\r\n\r\nMulti body',
    );
    expect(
      (JSON.parse(sanitized['jsonEscapedTabDiscoveredDigest'] as string) as { raw: string }).raw,
    ).toBe('X-Request-Id: req-tab\tAuthorization: Digest [REDACTED]\nX-Trace-Id: keep-tab-disc');
    expect(
      (JSON.parse(sanitized['jsonDoubledBackslashCookieDiscovery'] as string) as { raw: string })
        .raw,
    ).toBe('prefix\\nCookie: c=1');
    expect(
      (JSON.parse(sanitized['jsonDoubledBackslashBearerTermination'] as string) as { raw: string })
        .raw,
    ).toBe('Authorization: Bearer [REDACTED]\nX-Trace-Id: keep-dbl');
    expect(
      (JSON.parse(sanitized['jsonTripleBackslashCookieDiscovery'] as string) as { raw: string })
        .raw,
    ).toBe('prefix\\\nCookie: [REDACTED]\nX-Trace-Id: keep-triple-disc');
    expect(
      (JSON.parse(sanitized['jsonTripleBackslashBearerTermination'] as string) as { raw: string })
        .raw,
    ).toBe('Authorization: Bearer [REDACTED]\nX-Trace-Id: keep-triple-term');
    expect(
      (JSON.parse(sanitized['jsonClosingQuoteOnIndentedLine'] as string) as { raw: string }).raw,
    ).toBe('Authorization: Bearer [REDACTED]\n  ');
    expect(
      (
        JSON.parse(sanitized['jsonInnerSingleQuoteUnclosedBeforeNewline'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe('Authorization: [REDACTED]\nX-Trace-Id: keep-inner-1');
    expect(
      (JSON.parse(sanitized['jsonInnerSingleQuoteUnclosedAtEnd'] as string) as { raw: string }).raw,
    ).toBe('Authorization: [REDACTED]');
    expect(
      (JSON.parse(sanitized['jsonInnerSingleQuoteFolded'] as string) as { raw: string }).raw,
    ).toBe('Authorization: [REDACTED]\nX-Trace-Id: keep-inner-2');
    expect(sanitized['standaloneQuotedLiteralWithEscapedNewline']).toBe(
      '{Authorization: [REDACTED]}',
    );
    expect(
      (JSON.parse(sanitized['jsonEscapedWsBeforeNonIndentedHeader'] as string) as { raw: string })
        .raw,
    ).toBe('Authorization: Digest [REDACTED]\r\n   \r\nX-Trace-Id: keep-esc-ws-end');
    expect(
      (JSON.parse(sanitized['jsonEscapedTrueBlankBeforeIndentedBody'] as string) as { raw: string })
        .raw,
    ).toBe('Authorization: Digest [REDACTED]\r\n\r\n  indented body text');
    expect(
      (
        JSON.parse(sanitized['jsonEscapedFoldedColonlessDigestAfterHeader'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe(
      'X-Request-Id: req-noc-1\r\nAuthorization Digest [REDACTED]\r\nX-Trace-Id: keep-noc\r\n\r\nBody-noc',
    );
    expect(
      (
        JSON.parse(sanitized['jsonEscapedFoldedColonlessDigestAtStart'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe('Authorization Digest [REDACTED]\r\nX-Trace-Id: keep-noc-start\r\n\r\nBody-noc-start');
    expect(
      (
        JSON.parse(sanitized['jsonEscapedFoldedColonlessProxyDigest'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe(
      'Host: proxy.example.test\nProxy-Authorization Digest [REDACTED]\nX-Trace-Id: keep-proxy-noc\n\nBody-proxy-noc',
    );
    expect(
      (
        JSON.parse(sanitized['jsonDoubledBackslashColonlessDigestDiscovery'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe('prefix\\nAuthorization Digest realm="dbl-disc-keep", nonce="dbl-disc-keep-n"');
    expect(
      (
        JSON.parse(
          sanitized['jsonDoubledBackslashColonlessDigestUnquotedTermination'] as string,
        ) as {
          raw: string;
        }
      ).raw,
    ).toBe('Authorization Digest [REDACTED]\r\nX-Trace-Id: keep-dbl-noc');
    expect(
      (
        JSON.parse(sanitized['jsonEscapedSingleQuotedColonlessDigest'] as string) as {
          raw: string;
        }
      ).raw,
    ).toBe('Authorization Digest [REDACTED]\nX-Trace-Id: keep-sq-noc');

    // Operational token-count fields, paramsHash, and UUIDs MUST remain intact
    expect(sanitized['totalTokens']).toBe(2048);
    expect(sanitized['prompt_tokens']).toBe(1024);
    expect(sanitized['paramsHash']).toBe(paramsHash);
    expect(sanitized['uuid']).toBe(uuid);

    const serialized = JSON.stringify(sanitized);
    for (const leaked of [
      'a]b',
      'foo}bar',
      'n-plain-1',
      'deadbeefplain1',
      'foo],',
      'n-esc-2',
      'deadbeefesc2',
      ']lead-bracket',
      '}lead-brace',
      'n-lead-2b',
      'deadbeeflead2b',
      'x]y}z',
      'n-sq-2c',
      'deadbeefsq2c',
      'm]u',
      'm}r',
      'n-ml-1',
      'deadbeefml1',
      'a]b}c',
      'n-json-3',
      'deadbeefjson3',
      'bar]baz',
      'n-json-esc-3b',
      'deadbeefjsonesc3b',
      'unclosed]val',
      'n-unclosed-3c',
      'sq]e}1',
      'n-sqe-3d',
      'deadbeefsqe3d',
      'jk]1}2',
      'n-jk-1',
      'deadbeefjk1',
      'jk]c1',
      'jk}c2',
      'b]c',
      'deadbeefarr4',
      'p]user',
      'p}realm',
      'n-proxy-6',
      'deadbeefproxy6',
      'n5',
      'deadbeef5',
      'px]y}z',
      'n5proxy',
      'deadbeef5proxy',
      'j]k}l',
      'n5json',
      'deadbeef5json',
      'c}d',
      'cj]1',
      'cj}2',
      'cookie_after_brace_secret',
      'foo',
      ':bar',
      'deadbeef1234',
      ':bar2',
      'deadbeef4321',
      ':n1',
      'cafebabe9999',
      'deadbeef5678',
      'deadbeef9999',
      'dXNlcjpwYXNz',
      'extra',
      'ap-realm',
      'n-ap-1',
      'deadbeefap1',
      'fold-realm',
      'n-fold-1',
      'deadbeeffold1',
      'fold]r1',
      'fold}r2',
      'n-fold-punct',
      'deadbeefpunct',
      'fold-ws-1',
      'n-fold-ws',
      'deadbeefws',
      'foldsecret',
      'fold_json_cookie_secret',
      'n-jfold',
      'deadbeefjfold',
      'part1',
      'part2-secret',
      'pfold',
      'n-pfold',
      'deadbeefpfold',
      'sc_fold_1',
      'sc_fold_2',
      'nc-fold',
      'n-ncfold',
      'deadbeefncfold',
      'fold_brace_tok',
      'pretty_tok_secret',
      'n-ws-fold',
      'deadbeefwsfold',
      'c-ws-fold',
      'tokwsfold',
      'n-jws',
      'deadbeefjws',
      'multi-ws',
      'n-mws-fold',
      'deadbeefmwsfold',
      'ws-then-blank',
      'nc-ws',
      'n-ncws',
      'deadbeefncws',
      'qws-part1',
      'qws-part2-secret',
      'ws_brace_tok',
      'secret-fold-1',
      'start-realm-1',
      'secret-start-fold',
      'secret-tab',
      'secret-after-ws',
      'c-fold-1',
      'c-fold-2',
      'proxy-esc-realm',
      'p-esc-sec',
      'sc-esc-1',
      'sc-esc-2',
      'tab-disc-realm',
      'tab-disc-sec',
      'tok-dbl',
      'part2-dbl-sec',
      'triple-disc-sec',
      'tok-triple-term',
      'tok-indent-close',
      'unclosed-inner-sec',
      'unclosed-eof-sec',
      'folded-inner-1',
      'folded-inner-2',
      'standalone-esc',
      'part2-standalone-sec',
      'esc-ws-end-realm',
      'esc-blank-body-realm',
      'sec-noc-1',
      'sec-noc-2',
      'start-noc',
      'sec-noc-start-1',
      'sec-noc-start-2',
      'proxy-noc-realm',
      'proxy-noc-sec',
      'proxy-noc-resp',
      'part-dbl-noc-sec',
      'sq-noc-sec',
    ]) {
      expect(serialized, `must not leak ${leaked}`).not.toContain(leaked);
    }
  });
});
