import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { createOAuth } from './oauth.js';
import { createSealer } from './seal.js';
import { createUploads, MAX_UPLOAD_BYTES } from './upload.js';

const PORT = Number(process.env.PORT ?? 3333);
const DOCUMENSO_URL = (process.env.DOCUMENSO_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const MCP_PATH = process.env.MCP_PATH ?? '/mcp';
const API_BASE = `${DOCUMENSO_URL}/api/v2`;
const PUBLIC_URL = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const MCP_SECRET = process.env.MCP_SECRET ?? '';

type QueryValue = string | number | boolean | undefined;

type ApiRequestOptions = {
  token: string;
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
};

const verifyDocumensoToken = async (token: string) => {
  const response = await fetch(buildUrl('/template', { perPage: 1 }), {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });

  return response.ok;
};

const sealer = createSealer(MCP_SECRET);

const oauth = createOAuth({ publicUrl: PUBLIC_URL, mcpPath: MCP_PATH, sealer, verifyDocumensoToken });

const uploads = createUploads({ apiBase: API_BASE, publicUrl: PUBLIC_URL, mcpPath: MCP_PATH, sealer });

const recipientsSchema = z
  .array(
    z.object({
      email: z.string().email(),
      name: z.string().max(255).optional(),
      role: z.enum(['SIGNER', 'APPROVER', 'VIEWER', 'CC', 'ASSISTANT']).optional().describe('Default SIGNER'),
    }),
  )
  .min(1)
  .max(20)
  .describe('In tag order: the first recipient is r1 in the PDF tags, the second r2, and so on.');

const main = () => {
  const httpServer = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      console.error('Unhandled MCP request error', err);

      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' });
      }
    });
  });

  httpServer.listen(PORT, () => {
    console.log(`Documenso MCP listening on ${PUBLIC_URL}${MCP_PATH} (:${PORT}) -> ${API_BASE}`);
  });
};

const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname === `${MCP_PATH}/health`) {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (await oauth.handle(req, res, url)) {
    return;
  }

  if (await uploads.handle(req, res, url)) {
    return;
  }

  if (url.pathname !== MCP_PATH) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  // Stateless mode: no SSE stream or session teardown to serve.
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  const token = oauth.resolveBearer(req.headers.authorization);

  if (!token) {
    oauth.sendUnauthorized(res, 'Sign in to Documenso to use this connector');
    return;
  }

  const server = buildServer(token);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res);
};

const buildServer = (token: string) => {
  const server = new McpServer({ name: 'documenso', version: '0.1.0' });

  const call = async (options: Omit<ApiRequestOptions, 'token'>) =>
    toToolResult(await apiRequest({ ...options, token }));

  server.registerTool(
    'find_documents',
    {
      title: 'Find documents',
      description:
        'Search documents in the team the API token belongs to. Returns a paginated list with id, title, status and recipients.',
      inputSchema: {
        query: z.string().optional().describe('Text to search in titles and recipient emails'),
        status: z.enum(['DRAFT', 'PENDING', 'COMPLETED', 'REJECTED', 'CANCELLED']).optional(),
        templateId: z.number().optional().describe('Only documents created from this template'),
        folderId: z.string().optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => call({ method: 'GET', path: '/document', query: args }),
  );

  server.registerTool(
    'get_document',
    {
      title: 'Get document',
      description:
        'Get one document with its recipients (and their signing status/links), fields and envelopeId.',
      inputSchema: { documentId: z.number() },
      annotations: { readOnlyHint: true },
    },
    async ({ documentId }) => call({ method: 'GET', path: `/document/${documentId}` }),
  );

  server.registerTool(
    'find_templates',
    {
      title: 'Find templates',
      description: 'List templates available to the API token, with their recipients placeholders.',
      inputSchema: {
        query: z.string().optional(),
        type: z.enum(['PUBLIC', 'PRIVATE', 'ORGANISATION']).optional(),
        folderId: z.string().optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => call({ method: 'GET', path: '/template', query: args }),
  );

  server.registerTool(
    'get_template',
    {
      title: 'Get template',
      description:
        'Get one template with its recipient placeholders (their ids are needed by create_document_from_template) and fields.',
      inputSchema: { templateId: z.number() },
      annotations: { readOnlyHint: true },
    },
    async ({ templateId }) => call({ method: 'GET', path: `/template/${templateId}` }),
  );

  server.registerTool(
    'create_document_from_template',
    {
      title: 'Create document from template',
      description:
        'Create a document from a template. Map each template recipient placeholder id (from get_template) to a real person. Set distributeDocument to true to email it for signing right away.',
      inputSchema: {
        templateId: z.number(),
        recipients: z
          .array(
            z.object({
              id: z.number().describe('Recipient placeholder id from the template'),
              email: z.string().email(),
              name: z.string().optional(),
            }),
          )
          .min(1),
        distributeDocument: z.boolean().optional().describe('Send it for signing immediately'),
        externalId: z.string().max(255).optional(),
        folderId: z.string().optional(),
        prefillFields: z
          .array(z.record(z.unknown()))
          .optional()
          .describe('Optional field prefills, e.g. [{"id": 12, "type": "text", "value": "ACME"}]'),
      },
    },
    async (args) => call({ method: 'POST', path: '/template/use', body: args }),
  );

  server.registerTool(
    'send_document',
    {
      title: 'Send document for signing',
      description: 'Distribute a draft document to its recipients. This emails real people.',
      inputSchema: {
        documentId: z.number(),
        subject: z.string().max(254).optional(),
        message: z.string().max(5000).optional(),
        language: z
          .enum(['de', 'en', 'fr', 'es', 'it', 'nl', 'pl', 'pt-BR', 'ja', 'ko', 'zh', 'he'])
          .optional(),
        distributionMethod: z
          .enum(['EMAIL', 'NONE'])
          .optional()
          .describe('NONE creates signing links without sending emails'),
      },
    },
    async ({ documentId, ...meta }) =>
      call({
        method: 'POST',
        path: '/document/distribute',
        body: { documentId, meta: dropUndefined(meta) },
      }),
  );

  server.registerTool(
    'resend_document',
    {
      title: 'Resend signing request',
      description: 'Re-send the signing email to recipients of a pending document.',
      inputSchema: {
        documentId: z.number(),
        recipients: z.array(z.number()).min(1).describe('Recipient ids from get_document'),
      },
    },
    async (args) => call({ method: 'POST', path: '/document/redistribute', body: args }),
  );

  server.registerTool(
    'delete_document',
    {
      title: 'Delete document',
      description: 'Delete a document (pending documents are cancelled).',
      inputSchema: { documentId: z.number() },
      annotations: { destructiveHint: true },
    },
    async (args) => call({ method: 'POST', path: '/document/delete', body: args }),
  );

  server.registerTool(
    'get_audit_log',
    {
      title: 'Get audit log',
      description: 'Audit trail of a document. Pass the envelopeId from get_document.',
      inputSchema: {
        envelopeId: z.string(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ envelopeId, ...query }) =>
      call({
        method: 'GET',
        path: `/envelope/${encodeURIComponent(envelopeId)}/audit-log`,
        query,
      }),
  );

  server.registerTool(
    'find_folders',
    {
      title: 'Find folders',
      description: 'List document and template folders.',
      inputSchema: {
        parentId: z.string().optional(),
        type: z.enum(['DOCUMENT', 'TEMPLATE']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => call({ method: 'GET', path: '/folder', query: args }),
  );

  server.registerTool(
    'download_document',
    {
      title: 'Download document PDF',
      description: 'Download the signed (or original) PDF of a document.',
      inputSchema: {
        documentId: z.number(),
        version: z.enum(['signed', 'original']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ documentId, version }) => {
      const response = await fetch(
        buildUrl(`/document/${documentId}/download`, { version: version ?? 'signed' }),
        { headers: { Authorization: `Bearer ${token}` } },
      );

      if (!response.ok) {
        return errorResult(response.status, await response.text());
      }

      const blob = Buffer.from(await response.arrayBuffer()).toString('base64');

      return {
        content: [
          {
            type: 'resource',
            resource: {
              uri: `documenso://document/${documentId}.pdf`,
              mimeType: 'application/pdf',
              blob,
            },
          },
        ],
      } satisfies CallToolResult;
    },
  );

  server.registerTool(
    'create_upload_link',
    {
      title: 'Create upload link for a new document',
      description:
        'Preferred way to start a NEW document from the user\'s own PDF. Returns a link (valid 30 minutes, single use) where the user uploads the PDF; it becomes a DRAFT, nothing is sent. Signature and other boxes are placed by tags written in the PDF: {{SIGNATURE, r1}}, {{DATE, r1}}, {{NAME, r2}}, {{INITIALS, r1}}, {{TEXT, r2}}, {{CHECKBOX, r1}}, {{EMAIL, r1}}; r1 is recipients[0], r2 is recipients[1]. Give the user the link, wait until they say it is uploaded, then call get_upload_result.',
      inputSchema: {
        title: z.string().min(1).max(255),
        recipients: recipientsSchema,
        subject: z.string().max(254).optional().describe('Email subject used later when sending'),
        message: z.string().max(5000).optional().describe('Email message used later when sending'),
      },
    },
    async (args) => {
      const link = uploads.createUploadLink({ documensoToken: token, ...args });

      return jsonResult({
        ...link,
        next: 'Show the url to the user. After they upload, call get_upload_result with uploadId.',
      });
    },
  );

  server.registerTool(
    'get_upload_result',
    {
      title: 'Get upload result',
      description:
        'After the user uploaded through create_upload_link: returns the draft (documentId, editUrl, fields placed per recipient, warnings). Review warnings with the user before calling send_document.',
      inputSchema: { uploadId: z.string().uuid() },
      annotations: { readOnlyHint: true },
    },
    async ({ uploadId }) => {
      const summary = uploads.getResult(uploadId);

      if (!summary) {
        return errorText(
          'Nothing uploaded yet for this uploadId (or the result expired after 1 hour). Ask the user to finish the upload, or look for the draft with find_documents.',
        );
      }

      return jsonResult(summary);
    },
  );

  server.registerTool(
    'upload_document',
    {
      title: 'Upload a PDF as a new draft',
      description: `Create a DRAFT document from PDF bytes you actually have (base64), max ~3MB. Only use this when your client gives you the real file content; never reconstruct or invent base64. Otherwise use create_upload_link. Boxes are placed from tags in the PDF such as {{SIGNATURE, r1}}; r1 is recipients[0]. Nothing is sent. Check the returned warnings, then use send_document.`,
      inputSchema: {
        title: z.string().min(1).max(255),
        fileName: z.string().min(1).max(200).describe('e.g. "contract.pdf"'),
        contentBase64: z.string().min(8).describe('The PDF file, base64-encoded'),
        recipients: recipientsSchema,
        subject: z.string().max(254).optional(),
        message: z.string().max(5000).optional(),
      },
    },
    async ({ contentBase64, ...rest }) => {
      const pdf = Buffer.from(contentBase64.replace(/^data:[^,]*,/, ''), 'base64');

      if (pdf.byteLength > MAX_UPLOAD_BYTES) {
        return errorText('The PDF is too large for this tool. Use create_upload_link instead.');
      }

      try {
        return jsonResult(await uploads.createDraft({ token, pdf, ...rest }));
      } catch (err) {
        return errorText(err instanceof Error ? err.message : 'Upload failed');
      }
    },
  );

  server.registerTool(
    'api_request',
    {
      title: 'Call any Documenso v2 endpoint',
      description:
        'Escape hatch for anything the other tools do not cover (recipients, fields, envelopes, direct links, folders...). Path is relative to /api/v2, e.g. "/document/recipient/create-many". The spec is at /api/v2/openapi.json. GET for reads, POST for writes.',
      inputSchema: {
        method: z.enum(['GET', 'POST']),
        path: z.string().startsWith('/'),
        query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
        body: z.record(z.unknown()).optional(),
      },
    },
    async (args) => call(args),
  );

  return server;
};

const apiRequest = async ({ token, method, path, query, body }: ApiRequestOptions) => {
  const response = await fetch(buildUrl(path, query), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  return { status: response.status, ok: response.ok, text: await response.text() };
};

const buildUrl = (path: string, query?: Record<string, QueryValue>) => {
  const url = new URL(`${API_BASE}${path}`);

  // Block "/../" tricks that would escape /api/v2.
  if (!url.pathname.startsWith('/api/v2/')) {
    throw new Error(`Path must stay under /api/v2: ${path}`);
  }

  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  return url;
};

const toToolResult = (result: { status: number; ok: boolean; text: string }): CallToolResult => {
  if (!result.ok) {
    return errorResult(result.status, result.text);
  }

  return { content: [{ type: 'text', text: prettyJson(result.text) }] };
};

const jsonResult = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});

const errorText = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });

const errorResult = (status: number, text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: `Documenso API error ${status}: ${prettyJson(text)}` }],
});

const prettyJson = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
};

const dropUndefined = <T extends Record<string, unknown>>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
};

main();
