/**
 * SSO/OIDC conformance vectors (version 1), shared by the product verifier and
 * the independent test-side oracle.
 *
 * The tokens were signed with real RSA-2048 and P-256 keys; only the public
 * JWKs and the signed tokens are stored. Every rejection names the closed code
 * a conforming verifier must return, so the product implementation and the
 * harness oracle cannot drift apart without failing the same vector.
 *
 * This file is data only: no crypto, no I/O, no imports.
 */

export const SSO_CONFORMANCE_VERSION = 1 as const;

export interface SsoConformanceVector {
  readonly id: string;
  readonly description: string;
  readonly token: string;
  readonly clockSkewSeconds?: number;
  readonly algorithms?: readonly string[];
  readonly jwks?: 'primary' | 'rotated';
  readonly expect: { readonly ok: true } | { readonly ok: false; readonly code: string };
}

export interface SsoConformanceFixture {
  readonly version: 1;
  readonly nowMs: number;
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly algorithms: readonly string[];
  readonly jwks: { readonly keys: readonly Record<string, unknown>[] };
  readonly rotatedJwks: { readonly keys: readonly Record<string, unknown>[] };
  readonly identityClaims: Readonly<Record<string, unknown>>;
  readonly cases: readonly SsoConformanceVector[];
}

export const SSO_CONFORMANCE_FIXTURE: SsoConformanceFixture = {
  version: 1,
  nowMs: 1800000000000,
  expectedIssuer: 'https://idp.example',
  expectedAudience: 'db-stack',
  algorithms: ['RS256', 'ES256', 'PS256'],
  jwks: {
    keys: [
      {
        kty: 'RSA',
        n: 'orNubeNAwTyaqJYNZuPBAalRUSpg4OwpDmhE7fbcqSU2tz93MxlYKyq5uM5Zrk2qfmA5exiDHzU4olB1MOqdNh2F0h_cOk3W5sseI19XZjm8uFDoWVaZKPyY25XhhRi9V5i0vDuXnMvTYY0oxpHMCJejGLLza4Gmh4yRSXlIg8symoZQO8eAEdXBmbUpB9YAF631TvEKEqSRvCua5A5GOTKzV9qla0Mrli9qv1apbBGr235Cn5KaE-oyGfNE0T_-Qy7Rkjs_6QzWZ3MGPmzyOJDe9T63-tOwUUUVJszkl2NR0UuP6XT0ZCNr1kJtaK5J8rJ6b6DVBUVDZyCcxgje1Q',
        e: 'AQAB',
        kid: 'k1',
        use: 'sig',
      },
      {
        kty: 'EC',
        x: '65uctdAEwFhTggMH7f0gpsIAZWhgLl0TtHMhh5LsEmU',
        y: 'HC0B59eFy0I3cNZyxbdUlb3V35ZFPRmGJYBzHj-nYH8',
        crv: 'P-256',
        kid: 'e1',
        use: 'sig',
      },
    ],
  },
  rotatedJwks: {
    keys: [
      {
        kty: 'RSA',
        n: 'pAuHiLKV-S_GzVu7srjLonXEQTxUv1lm-TYlx2DfRCn-T-vu_hIe8XSWBGGRUmlF8q3DXrK6V9DsBm_4LS6wsgksvhP8ClZ6SkW1aCZXPxKK9MUayxq1tUfThpHkz79EhsMklnTfuc1_1RVK94pN8PUt6IxOKbGCplK1NUpVOOK7j0VTaCatYpKgzKyuD3SeZe6zyAYH1YEzC97lSP8mau-MOMOYPbDmUBy7s8d617ecA-PZpwB2Ig2QUoYRTUSCm5txLhPi28i0yD8o-2BUcVdSxo99YFD8CAiQlV6eCIhCdDAWFchEvNI5RaLfJEcYulnZqHSrAVQUu7vDS1d5PQ',
        e: 'AQAB',
        kid: 'k2',
        use: 'sig',
      },
    ],
  },
  identityClaims: {
    iss: 'https://idp.example',
    aud: 'db-stack',
    sub: 'user-1',
    iat: 1800000000,
    exp: 1800000300,
    email: 'alice@example.test',
    department: 'platform',
    region: 'eu',
    clearance: 'restricted',
    roles: ['admin', 'auditor'],
    groups: ['platform', 'secops'],
    employeeId: 'E-1042',
    costCenter: 'CC-77',
    manager: 'user-0',
  },
  cases: [
    {
      id: 'valid-rs256',
      description: 'valid RS256 token with 14 claims verifies',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.LB3sOPiknReuocdS7FpQzB5mCnbdUI-4wQUu7b83J8ibYTJ9xbSbrUNFIF3HajJ7NtNad4cUTyljA3Fdme1gpAQhApv2fJnLuLBV60n1mLE37PqqScEQUUoMwUnJ2eCYXFqcaLGhIHS_odQjSHzS78JRa6mZwqrr9_D-jHEj1LLYTNJura94vdjRJE5WmhpH6xISVJ5rbwoDioPNWfVbx34n3hyoVa_cFgFCD_XbKhRUWXq4DGLsnIUGc5CQWkh7cIOaZ-uHvE0U4NXH4e9OHpG33lQD6IMrkZ9C2UPNF0d2ibqn8YG5OyXXGvrmYA3YNxJY6mYVKr_2vaBklZkxtA',
      expect: {
        ok: true,
      },
    },
    {
      id: 'valid-es256',
      description: 'valid ES256 token verifies with an EC JWK',
      token:
        'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImUxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.gV11c3dqQpVquNj3_XmTlltrV1KT8XheX06jKVDLacgvAMzvLukDV3DFqjmn6XzOnd7dp63zQBjGNygAwiB_xw',
      expect: {
        ok: true,
      },
    },
    {
      id: 'valid-ps256',
      description: 'valid PS256 token verifies with RSA-PSS',
      token:
        'eyJhbGciOiJQUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.ha2eKJJlvDA7rWdyLLWfhJ6t8fSaVptjg7tLXwxqYJ9TKf5pN7Ha1e_JA432xCAvhb5XPNNIMy-s4IHFPfCDtg0KXQubt7E3heL4PW9ub0tfAuQ76PvWAN8R-g5dhtobHH-sXMIdQgFctapMuKBugEBhtsUidbMzpAw4QZy2_rISW7HQs21u9dmnd2YwJXbaJgdyAsFBBNY9dtmuWJUuS-uBXqjEEkK_hrCylUV4w2MdXrD9m0P8btZoRTxGac46L2NvsYV_jTzqHIIJ38Z0SBHk4cHdhg80MfMmHO9fZrIUP9QIOLut6Rlt4bplQJy4bWtRX21_JUOi-ZtEQaFZmg',
      expect: {
        ok: true,
      },
    },
    {
      id: 'valid-aud-array',
      description: 'an audience array containing the expected audience verifies',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjpbIm90aGVyLWNsaWVudCIsImRiLXN0YWNrIl0sInN1YiI6InVzZXItMSIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMzAwLCJlbWFpbCI6ImFsaWNlQGV4YW1wbGUudGVzdCIsImRlcGFydG1lbnQiOiJwbGF0Zm9ybSIsInJlZ2lvbiI6ImV1IiwiY2xlYXJhbmNlIjoicmVzdHJpY3RlZCIsInJvbGVzIjpbImFkbWluIiwiYXVkaXRvciJdLCJncm91cHMiOlsicGxhdGZvcm0iLCJzZWNvcHMiXSwiZW1wbG95ZWVJZCI6IkUtMTA0MiIsImNvc3RDZW50ZXIiOiJDQy03NyIsIm1hbmFnZXIiOiJ1c2VyLTAifQ.DJDFQnYF8CXn3Ly45u0cUBYc3TfDyBhI4TOK3xQ5lSjZHgFG5prxZuj8GYeGiG-266TpSYD0oc_35fNwfafgiytQ9jGkrHF7HtxBJJL3nrbcPWbsoI5sJ9DYcsklENkbHKNCy_-6hKqfbNLNF7aF10onq3rvifpKkDoo2XdXYLhZFN9FfHZqfpoNrLR89CPGR7hrnEX3kATVy2eBFw1XkCkq29rFDfeMARJ9JR_bqk6sNijkn6jstKTEbzJnxkbLf5INWFFJX_pALJ9GTdKjFRwdsY-GNRZ8e1IMybPM2uTE8kx1TwV5Dzo84UFQcH_cH9cw-WgGij44J0JAhfJr6A',
      expect: {
        ok: true,
      },
    },
    {
      id: 'within-skew',
      description: 'a token that expired within the allowed skew is accepted',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTc5OTk5OTk5NSwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.MpSW_U28HkgGoHAuW0SoJpAGQAlEUJzmQMklgUyAq0i02n4QiPXi47AicYfBW80QwjmMtnEfAFWMu1vhHIs97SdoRNIXNdEG0SLhI7m_CimjsTzDAQWYL18s-PmyP-GWXeRYQBrYQlJSAg89W3gtT3Z0jF0Ja_dvUweA_mth0oSng9s17yx3Bl4Rlw7KoLylcZcPdnStIpdwx_XQ8sPo82WNXp1poBnfK8ICYWpC_ufPtm6bMBY0dNGeOmayq3hRrTjgDJCjWLXlGMta9Wfvw4l3hVnet1jnOIsI6lJOOKit6TNpuslM5lNz3e9S8efsyhock2cni3j_iBkLflLsAQ',
      clockSkewSeconds: 10,
      expect: {
        ok: true,
      },
    },
    {
      id: 'tampered-payload',
      description: 'a modified payload invalidates the signature',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJhdHRhY2tlciIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMzAwLCJlbWFpbCI6ImFsaWNlQGV4YW1wbGUudGVzdCIsImRlcGFydG1lbnQiOiJwbGF0Zm9ybSIsInJlZ2lvbiI6ImV1IiwiY2xlYXJhbmNlIjoicmVzdHJpY3RlZCIsInJvbGVzIjpbImFkbWluIiwiYXVkaXRvciJdLCJncm91cHMiOlsicGxhdGZvcm0iLCJzZWNvcHMiXSwiZW1wbG95ZWVJZCI6IkUtMTA0MiIsImNvc3RDZW50ZXIiOiJDQy03NyIsIm1hbmFnZXIiOiJ1c2VyLTAifQ.LB3sOPiknReuocdS7FpQzB5mCnbdUI-4wQUu7b83J8ibYTJ9xbSbrUNFIF3HajJ7NtNad4cUTyljA3Fdme1gpAQhApv2fJnLuLBV60n1mLE37PqqScEQUUoMwUnJ2eCYXFqcaLGhIHS_odQjSHzS78JRa6mZwqrr9_D-jHEj1LLYTNJura94vdjRJE5WmhpH6xISVJ5rbwoDioPNWfVbx34n3hyoVa_cFgFCD_XbKhRUWXq4DGLsnIUGc5CQWkh7cIOaZ-uHvE0U4NXH4e9OHpG33lQD6IMrkZ9C2UPNF0d2ibqn8YG5OyXXGvrmYA3YNxJY6mYVKr_2vaBklZkxtA',
      expect: {
        ok: false,
        code: 'E_BAD_SIGNATURE',
      },
    },
    {
      id: 'tampered-signature',
      description: 'a modified signature is rejected',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.AB3sOPiknReuocdS7FpQzB5mCnbdUI-4wQUu7b83J8ibYTJ9xbSbrUNFIF3HajJ7NtNad4cUTyljA3Fdme1gpAQhApv2fJnLuLBV60n1mLE37PqqScEQUUoMwUnJ2eCYXFqcaLGhIHS_odQjSHzS78JRa6mZwqrr9_D-jHEj1LLYTNJura94vdjRJE5WmhpH6xISVJ5rbwoDioPNWfVbx34n3hyoVa_cFgFCD_XbKhRUWXq4DGLsnIUGc5CQWkh7cIOaZ-uHvE0U4NXH4e9OHpG33lQD6IMrkZ9C2UPNF0d2ibqn8YG5OyXXGvrmYA3YNxJY6mYVKr_2vaBklZkxtA',
      expect: {
        ok: false,
        code: 'E_BAD_SIGNATURE',
      },
    },
    {
      id: 'alg-none',
      description: 'alg none is refused by the algorithm allow-list',
      token:
        'eyJhbGciOiJub25lIiwidHlwIjoiSldUIiwia2lkIjoiazEifQ.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.',
      expect: {
        ok: false,
        code: 'E_ALGORITHM_NOT_ALLOWED',
      },
    },
    {
      id: 'alg-hs256',
      description: 'symmetric algorithms are never in the allow-list',
      token:
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.bm90LWEtcmVhbC1obWFj',
      expect: {
        ok: false,
        code: 'E_ALGORITHM_NOT_ALLOWED',
      },
    },
    {
      id: 'algorithm-not-configured',
      description: 'an algorithm outside the request allow-list is refused',
      token:
        'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImUxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.gV11c3dqQpVquNj3_XmTlltrV1KT8XheX06jKVDLacgvAMzvLukDV3DFqjmn6XzOnd7dp63zQBjGNygAwiB_xw',
      algorithms: ['RS256'],
      expect: {
        ok: false,
        code: 'E_ALGORITHM_NOT_ALLOWED',
      },
    },
    {
      id: 'unknown-kid',
      description: 'a kid absent from the JWKS is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6Im1pc3Npbmcta2V5In0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.lwH_BTrSpH9UbhWALYWGt6UNuffNkYj_XELBvqvdCMLTXsYQpwk2tWFamTTPR1I9yJBo2ExbljbjYc0OOnvdMJzuX9p5YqYh0p7WnYTdjNoWhIMB1Q2ob0OZZqOSTXWkO8ZlMZWc7gtNilYPEn4Z24kSEOhgirsZn9-sLJiqevdq1pmb6rjCVCKuX7DHtY1o6eKjbW344N_GzlyWHTirDNdapqnzNqkTvDpjamKF6iEd1cBp8GQd7_wFTktnLAUuiyrN_E1fTbdeC4peqUBfk4Xk9uYBtAKp8askHyiDzbLmBEOOdM3BnectrRrLhAUcwEk444vWhZ8sFPhXMGvA3g',
      expect: {
        ok: false,
        code: 'E_UNKNOWN_KID',
      },
    },
    {
      id: 'wrong-key-type',
      description: 'an EC key cannot verify an RS256 token',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImUxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.jG9WlbOS1qxf6gRQ9WzDWb0RvMrR4JtgPwxWJH0qVr_ipE8C10O0Mk5Iy1FOQ4AiyKgpu5-uEEFmjwunzmUj1XXnqeAtvIDb9YzI2VkUCfE9ism7BmRUp9m9s3dCXh7gLhO4O_eboGEC4tOpAFJh2ujphADAeActp_buv3QFPrLnML7wm_hp06VebWCmpMqs4bWpzVTfJSel1GCzGX9ebHGMJRmuOzKX_YtguwijUkn_2sM0FC9kOPC0MNXRhrNQhkDqlr0ZCiIn8nglHrAuWVLS16REM3QCCiyRZMAFHrwEZWjBB7a966svMs-Fr2qBB1BiGOH_3db54JiQuP4Zug',
      expect: {
        ok: false,
        code: 'E_BAD_SIGNATURE',
      },
    },
    {
      id: 'rotated-kid-accepted',
      description: 'a rotated-in kid verifies against the new JWKS',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsyIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.HY4pdotxwkogAKuJ7DysY90qDjaOQqkmkF6LzQ1pCFyRSlo7b6TA3zYrNyiMfgbCkZxZGUczWmoudstE2Ehi0jE6EzZwxhaznvIp2sq2cb5b1DaZOIqpkc-MCkjIlQdBPc_RRtses6tYAWOqHDbcvnPLwvR_HI0X4VQZQBbQ22D3jJyqTOyDf_9MtzZwNavR04D8gJaRyxTareb7KQmtPxu9bvBpAWLftYLojw56xeAvsKmAqEAuqiOmtF8Uq6hCqZbfMQwr-gujfWAcJCOLWU3qAF21SKaMFfesXWTrRbJ034MmRxPDzNq0WN-VY7A7AJOBeXunJ6msQtsH_ppQMw',
      jwks: 'rotated',
      expect: {
        ok: true,
      },
    },
    {
      id: 'retired-kid-rejected',
      description: 'a kid removed from the JWKS is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.LB3sOPiknReuocdS7FpQzB5mCnbdUI-4wQUu7b83J8ibYTJ9xbSbrUNFIF3HajJ7NtNad4cUTyljA3Fdme1gpAQhApv2fJnLuLBV60n1mLE37PqqScEQUUoMwUnJ2eCYXFqcaLGhIHS_odQjSHzS78JRa6mZwqrr9_D-jHEj1LLYTNJura94vdjRJE5WmhpH6xISVJ5rbwoDioPNWfVbx34n3hyoVa_cFgFCD_XbKhRUWXq4DGLsnIUGc5CQWkh7cIOaZ-uHvE0U4NXH4e9OHpG33lQD6IMrkZ9C2UPNF0d2ibqn8YG5OyXXGvrmYA3YNxJY6mYVKr_2vaBklZkxtA',
      jwks: 'rotated',
      expect: {
        ok: false,
        code: 'E_UNKNOWN_KID',
      },
    },
    {
      id: 'expired',
      description: 'an expired token is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTc5OTk5OTk5OSwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.InACYpd0lyxDfQTmnym7t0NWO4VhNUDbI2qIGDhH1dU35lC-fdFMvrOwS-qLEWR9-TH_9FVH3W_tabLN5muYeBcdFhK17ldvimyBrBtGHuZYY8pDuMzy-V42a8zr8nqsO0tJ3yoTk3Sds5gt-PP5vDCWjedE7TKGMp5F4BojYOKoic4zqns4rGmjLPk7aStCc8u52GuA1MYC4vkgIn5aQppX3OmnNaxLLoaMeS7MIda1Q4XDVR_a6S5vT76VNx6T8BNJYWwKMNhbPlAfOZg3ZoPcMXovqiQBlym25Tuwy0lFHXGHiPpt4tOO1Mw6d6yjX07qQE9Y9Y9oqpnltQJewQ',
      expect: {
        ok: false,
        code: 'E_TOKEN_EXPIRED',
      },
    },
    {
      id: 'not-yet-valid',
      description: 'a token before nbf is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIiwibmJmIjoxODAwMDAwMDYwfQ.RyvHJnBwzVF1TdIYHUi2hTmIhvgZ6sHmFKe0sNei9_DUHBtWWvwndqIBOZn7bYuWuT662N76bfdQoHGoL63gh1J8sdAbcMz6m4VWXiaXaxSZRLJkhdZFLROc_DhRFHQKI6ICJxmGJWc0fqQsWFDHBKRC8F1jDG9Idv8oA9cyMgdtZUdfBNwD6V0UfsblHnDq6cbj4AwwJj9FZ1C0_oqSA5uPSN4hRp5d1zHdzGNY4EsAzVgVPRIUgThfNy_iyIHf0i9ddwdErppV3tt-miDKMS-HmYjiRSc01iEaonZ5-orIJiXIrPCws-yKQUiEZ7og7B0Z4NFMklKYgGq33p2WXA',
      expect: {
        ok: false,
        code: 'E_TOKEN_NOT_YET_VALID',
      },
    },
    {
      id: 'wrong-issuer',
      description: 'an unexpected issuer is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2V2aWwuZXhhbXBsZSIsImF1ZCI6ImRiLXN0YWNrIiwic3ViIjoidXNlci0xIiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDAzMDAsImVtYWlsIjoiYWxpY2VAZXhhbXBsZS50ZXN0IiwiZGVwYXJ0bWVudCI6InBsYXRmb3JtIiwicmVnaW9uIjoiZXUiLCJjbGVhcmFuY2UiOiJyZXN0cmljdGVkIiwicm9sZXMiOlsiYWRtaW4iLCJhdWRpdG9yIl0sImdyb3VwcyI6WyJwbGF0Zm9ybSIsInNlY29wcyJdLCJlbXBsb3llZUlkIjoiRS0xMDQyIiwiY29zdENlbnRlciI6IkNDLTc3IiwibWFuYWdlciI6InVzZXItMCJ9.SGEF4YucgwqeKBge8sNasOJPuiQBaRmikJE2mqCERewwcBDeIvjZxo_zcrGjdOatxXjj1IJPehY5pfxQjNFpML0OW-5pdAmAkMgW_DCd_RZqnFZEhkJQAszMdSF6l6SHEtjBmn74yOcWe_VCNOA2y8K2OL7kOApDL2xX2c_X1x1KrfNFWe_E5lisE4OgWzWkp9Pk8GxWDyigm36K9RMZuQ-24wM-mjvUAnx1H5suztMGaH6hJotuTv2rZHpYR5lEhSHd2LCmRac0bRsZ4sswJu74kuRgNrIrgoEaQi4R6nrFl9ZWgqcnV5MzV3xKD9R2O6rHHahsdZ6ZxkbVAcQsMA',
      expect: {
        ok: false,
        code: 'E_ISSUER_MISMATCH',
      },
    },
    {
      id: 'wrong-audience',
      description: 'an unexpected audience is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoib3RoZXItc2VydmljZSIsInN1YiI6InVzZXItMSIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMzAwLCJlbWFpbCI6ImFsaWNlQGV4YW1wbGUudGVzdCIsImRlcGFydG1lbnQiOiJwbGF0Zm9ybSIsInJlZ2lvbiI6ImV1IiwiY2xlYXJhbmNlIjoicmVzdHJpY3RlZCIsInJvbGVzIjpbImFkbWluIiwiYXVkaXRvciJdLCJncm91cHMiOlsicGxhdGZvcm0iLCJzZWNvcHMiXSwiZW1wbG95ZWVJZCI6IkUtMTA0MiIsImNvc3RDZW50ZXIiOiJDQy03NyIsIm1hbmFnZXIiOiJ1c2VyLTAifQ.EnU09LQ8TZf64IKQmxX9j89j6PPIlh6--cjsrkcdh-8xTgiAEtqkI3L7H-66ypmR3W3mN2dKCCiRzgH-xprlo4rnB9Vha8afzmOParGi-1WjXIc0kSunaH1sASe64w3aGWEaIJl6NYuaLBGY9HvOe8dstPp4uhk0n1oH-xxbsTLOeUZ2Z9jjAz2COy4wiQvWuL2AklP94JGoVpxVzGqV1P5qcm-ch4K0OgDRw4zjJG6yZOjxkelu5C8nYGRMfCjUd44h28ltBQkO1Ga1hF3UEXA0J5seRO5oXVND5v6uTZ4vzMuoCySrXJLuErAoYu6IETFSoilJSAcwTWxHyzbfSg',
      expect: {
        ok: false,
        code: 'E_AUDIENCE_MISMATCH',
      },
    },
    {
      id: 'missing-subject',
      description: 'a token without a subject is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDMwMCwiZW1haWwiOiJhbGljZUBleGFtcGxlLnRlc3QiLCJkZXBhcnRtZW50IjoicGxhdGZvcm0iLCJyZWdpb24iOiJldSIsImNsZWFyYW5jZSI6InJlc3RyaWN0ZWQiLCJyb2xlcyI6WyJhZG1pbiIsImF1ZGl0b3IiXSwiZ3JvdXBzIjpbInBsYXRmb3JtIiwic2Vjb3BzIl0sImVtcGxveWVlSWQiOiJFLTEwNDIiLCJjb3N0Q2VudGVyIjoiQ0MtNzciLCJtYW5hZ2VyIjoidXNlci0wIn0.RtErBj-UOS2kGHu8bjv1yH5CmBMFI3Rhe1VUUvak_09TK5wTk7zk8hlx-AN12n0Hltgvk7JpsJxRoucyFHVdw6wmumWwitctWaFN_RJUWUt14kjRiibsLcU9ndCAJ6mNVSefeIoJru8AsTRoTitHQ-XyM57Ho88r8IEPCptBpcIzHctR4W0N-Olbk_DDaF1dERzPeDMoL4Yb8qTk5h2vzCluMMcvXqfrReEhvB6a3dtD0eGiPRzmukZ7ZR8i4hQCPZleiDqCDlLljNqNi6kv1KcU_kFRzGNb7-OUZ1XxFJgUnmHEcW9fpNFnYfy2k6_BoXpsaE957l3AhuTIAH6wMw',
      expect: {
        ok: false,
        code: 'E_MISSING_SUBJECT',
      },
    },
    {
      id: 'missing-exp',
      description: 'a token without an expiry is refused',
      token:
        'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImsxIn0.eyJpc3MiOiJodHRwczovL2lkcC5leGFtcGxlIiwiYXVkIjoiZGItc3RhY2siLCJzdWIiOiJ1c2VyLTEiLCJpYXQiOjE4MDAwMDAwMDAsImVtYWlsIjoiYWxpY2VAZXhhbXBsZS50ZXN0IiwiZGVwYXJ0bWVudCI6InBsYXRmb3JtIiwicmVnaW9uIjoiZXUiLCJjbGVhcmFuY2UiOiJyZXN0cmljdGVkIiwicm9sZXMiOlsiYWRtaW4iLCJhdWRpdG9yIl0sImdyb3VwcyI6WyJwbGF0Zm9ybSIsInNlY29wcyJdLCJlbXBsb3llZUlkIjoiRS0xMDQyIiwiY29zdENlbnRlciI6IkNDLTc3IiwibWFuYWdlciI6InVzZXItMCJ9.lYbwmPKyx6A-8gesP4OCWdbt7urk6gJGPDklt6-HTAx6o6-6cZ66E33Pc4j6cQotpmIHwpX5SDi87zvlKKx1njFNFR9_i_k1hoRX1C4Y68EAYKZYRAAHnluUCPFbP_jxSU-zmI4oZ_O28zKSTBbQV5PBBwoIvVLraelIbcrIYjSCKaSBcQomkiBTny9xvZ1_vtM7Ey-P54jmo_bsbnmC9YEPFo39KzQ5W6o7yIIGw9kNC1e2TCE137t9Y8P9_fFjLvKxK7yb-27xh4-B75Y8S4B2DxoKl7R9dGnhSt70_CcwOPDVabLZgVloKv-NL409yCX728evh_gzUfnZwl0QMA',
      expect: {
        ok: false,
        code: 'E_MALFORMED_TOKEN',
      },
    },
    {
      id: 'malformed-base64',
      description: 'non-base64url segments are refused',
      token: '!!!.!!!.!!!',
      expect: {
        ok: false,
        code: 'E_MALFORMED_TOKEN',
      },
    },
    {
      id: 'malformed-json',
      description: 'a non-JSON segment is refused',
      token: 'bm90LWpzb24.e30.c2ln',
      expect: {
        ok: false,
        code: 'E_MALFORMED_TOKEN',
      },
    },
  ],
};

export const SSO_CONFORMANCE_VECTORS: readonly SsoConformanceVector[] = SSO_CONFORMANCE_FIXTURE.cases;
