import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Sealer } from './seal.js';

const CODE_TTL_SECONDS = 5 * 60;
const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_BODY_BYTES = 64 * 1024;

type OAuthOptions = {
  publicUrl: string;
  mcpPath: string;
  sealer: Sealer;
  verifyDocumensoToken: (token: string) => Promise<boolean>;
};

type ClientPayload = { redirectUris: string[]; name?: string };

type CodePayload = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  documensoToken: string;
};

type GrantPayload = { clientId: string; documensoToken: string };

/**
 * Minimal OAuth 2.1 authorization server for MCP clients that connect by URL
 * only (Claude Duet, claude.ai connectors). The "login" is the user pasting a
 * Documenso API token once; clients then get sealed, expiring access tokens.
 */
export const createOAuth = ({ publicUrl, mcpPath, sealer, verifyDocumensoToken }: OAuthOptions) => {
  const issuer = publicUrl;
  const resource = `${publicUrl}${mcpPath}`;
  const resourceMetadataUrl = `${publicUrl}/.well-known/oauth-protected-resource${mcpPath}`;

  const protectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    resource_name: 'Documenso',
  };

  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['documenso'],
  };

  /** Returns true when the request was an OAuth route and has been answered. */
  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const path = url.pathname;

    if (path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
      setCors(res);

      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return true;
      }
    }

    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      sendJson(res, 200, protectedResourceMetadata);
      return true;
    }

    if (
      path.startsWith('/.well-known/oauth-authorization-server') ||
      path.startsWith('/.well-known/openid-configuration')
    ) {
      sendJson(res, 200, authorizationServerMetadata);
      return true;
    }

    if (path === '/oauth/register' && req.method === 'POST') {
      await handleRegister(req, res);
      return true;
    }

    if (path === '/oauth/authorize' && req.method === 'GET') {
      handleAuthorizeForm(res, url.searchParams);
      return true;
    }

    if (path === '/oauth/authorize' && req.method === 'POST') {
      await handleAuthorizeSubmit(req, res);
      return true;
    }

    if (path === '/oauth/token' && req.method === 'POST') {
      await handleToken(req, res);
      return true;
    }

    return false;
  };

  /** Resolves an MCP bearer token to the Documenso API token behind it. */
  const resolveBearer = (header: string | undefined) => {
    const bearer = (header ?? '').replace(/^Bearer\s+/i, '').trim();

    if (!bearer) {
      return null;
    }

    // Raw Documenso tokens still work for header-capable clients (Claude Code).
    if (bearer.startsWith('api_')) {
      return bearer;
    }

    return sealer.unseal<GrantPayload>('access', bearer)?.documensoToken ?? null;
  };

  const sendUnauthorized = (res: ServerResponse, description: string) => {
    res.setHeader(
      'WWW-Authenticate',
      `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token", error_description="${description}"`,
    );
    sendJson(res, 401, { error: 'invalid_token', error_description: description });
  };

  const handleRegister = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];

    if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
      sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be https (or http on localhost) URLs',
      });
      return;
    }

    const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined;
    const clientId = sealer.seal<ClientPayload>('client', { redirectUris, name: clientName });

    sendJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  };

  const validateAuthorizeParams = (params: URLSearchParams) => {
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const client = sealer.unseal<ClientPayload>('client', clientId);

    if (!client) {
      return { error: 'Unknown client. Remove the connector and add it again.' } as const;
    }

    if (!client.redirectUris.includes(redirectUri)) {
      return { error: 'The redirect URI does not match this client.' } as const;
    }

    if (params.get('response_type') !== 'code') {
      return { error: 'Only response_type=code is supported.' } as const;
    }

    if (!params.get('code_challenge') || params.get('code_challenge_method') !== 'S256') {
      return { error: 'PKCE with S256 is required.' } as const;
    }

    return { client, clientId, redirectUri } as const;
  };

  const handleAuthorizeForm = (res: ServerResponse, params: URLSearchParams, error?: string) => {
    const validated = validateAuthorizeParams(params);

    if ('error' in validated) {
      sendHtml(res, 400, renderPage({ title: 'Cannot connect', message: validated.error ?? '' }));
      return;
    }

    const hidden = [
      'client_id',
      'redirect_uri',
      'state',
      'code_challenge',
      'code_challenge_method',
      'response_type',
      'scope',
    ]
      .map((name) => {
        const value = params.get(name);

        return value === null ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
      })
      .join('');

    sendHtml(
      res,
      error ? 400 : 200,
      renderPage({
        title: 'Connect Documenso',
        message: `<b>${escapeHtml(validated.client.name ?? 'An app')}</b> wants to use your Documenso documents and templates. It will return to <code>${escapeHtml(new URL(validated.redirectUri).host)}</code>.`,
        form: `<form method="post" action="/oauth/authorize">${hidden}
          <label for="token">Documenso API token</label>
          <input id="token" name="documenso_token" type="password" autocomplete="off" placeholder="api_..." required>
          <p class="hint">Create one in Documenso under Settings &rarr; API tokens. Delete that token to disconnect this app.</p>
          ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
          <button type="submit">Connect</button>
        </form>`,
      }),
      // Chrome applies form-action to the redirect after the POST, so the
      // client's callback origin must be allowed or the hand-off is blocked.
      new URL(validated.redirectUri).origin,
    );
  };

  const handleAuthorizeSubmit = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const params = new URLSearchParams();

    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'string') {
        params.set(key, value);
      }
    }

    const validated = validateAuthorizeParams(params);

    if ('error' in validated) {
      sendHtml(res, 400, renderPage({ title: 'Cannot connect', message: validated.error ?? '' }));
      return;
    }

    const documensoToken = (params.get('documenso_token') ?? '').trim();

    if (!documensoToken || !(await verifyDocumensoToken(documensoToken))) {
      handleAuthorizeForm(res, params, 'That token was not accepted by Documenso.');
      return;
    }

    const code = sealer.seal<CodePayload>(
      'code',
      {
        clientId: validated.clientId,
        redirectUri: validated.redirectUri,
        codeChallenge: params.get('code_challenge') ?? '',
        documensoToken,
      },
      CODE_TTL_SECONDS,
    );

    const redirect = new URL(validated.redirectUri);
    redirect.searchParams.set('code', code);

    const state = params.get('state');

    if (state) {
      redirect.searchParams.set('state', state);
    }

    res.writeHead(302, { Location: redirect.toString() }).end();
  };

  const handleToken = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const grantType = body.grant_type;
    const clientId = typeof body.client_id === 'string' ? body.client_id : '';

    if (grantType === 'authorization_code') {
      const code = sealer.unseal<CodePayload>('code', String(body.code ?? ''));

      if (
        !code ||
        code.clientId !== clientId ||
        code.redirectUri !== body.redirect_uri ||
        !verifyPkce(String(body.code_verifier ?? ''), code.codeChallenge)
      ) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return;
      }

      sendJson(res, 200, issueTokens({ clientId, documensoToken: code.documensoToken }));
      return;
    }

    if (grantType === 'refresh_token') {
      const grant = sealer.unseal<GrantPayload>('refresh', String(body.refresh_token ?? ''));

      if (!grant || grant.clientId !== clientId) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return;
      }

      // Deleted or expired Documenso tokens end the grant here.
      if (!(await verifyDocumensoToken(grant.documensoToken))) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Documenso token revoked' });
        return;
      }

      sendJson(res, 200, issueTokens({ clientId, documensoToken: grant.documensoToken }));
      return;
    }

    sendJson(res, 400, { error: 'unsupported_grant_type' });
  };

  const issueTokens = (grant: GrantPayload) => ({
    access_token: sealer.seal<GrantPayload>('access', grant, ACCESS_TTL_SECONDS),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: sealer.seal<GrantPayload>('refresh', grant, REFRESH_TTL_SECONDS),
    scope: 'documenso',
  });

  return { handle, resolveBearer, sendUnauthorized };
};

const verifyPkce = (verifier: string, challenge: string) => {
  if (!verifier || !challenge) {
    return false;
  }

  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);

  return computed.length === expected.length && timingSafeEqual(computed, expected);
};

const isAllowedRedirectUri = (value: unknown) => {
  if (typeof value !== 'string') {
    return false;
  }

  try {
    const url = new URL(value);

    if (url.hash) {
      return false;
    }

    if (url.protocol === 'https:') {
      return true;
    }

    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
};

const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;

    if (size > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }

    chunks.push(chunk as Buffer);
  }

  const text = Buffer.concat(chunks).toString('utf8');

  if ((req.headers['content-type'] ?? '').includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(text);

      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  return Object.fromEntries(new URLSearchParams(text));
};

const setCors = (res: ServerResponse) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version');
};

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
};

export const sendHtml = (res: ServerResponse, status: number, html: string, formActionOrigin?: string) => {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formActionOrigin ? ` ${formActionOrigin}` : ''}`,
    'Referrer-Policy': 'no-referrer',
  });
  res.end(html);
};

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

export const renderPage = ({ title, message, form = '' }: { title: string; message: string; form?: string }) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#f6f7f6;color:#1a1a1a;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
  main{background:#fff;border:1px solid #e3e5e3;border-radius:12px;padding:28px;max-width:420px;width:100%;box-sizing:border-box}
  h1{font-size:20px;margin:0 0 12px} p{line-height:1.5;margin:0 0 16px} code{background:#f1f2f1;padding:1px 5px;border-radius:4px}
  label{display:block;font-weight:600;margin-bottom:6px}
  input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cfd3cf;border-radius:8px;font-size:15px}
  .hint{color:#5c625c;font-size:13px;margin-top:8px} .error{color:#b42318}
  button{width:100%;padding:11px;border:0;border-radius:8px;background:#a2e771;color:#0d2600;font-weight:600;font-size:15px;cursor:pointer}
</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${message}</p>${form}</main></body></html>`;
