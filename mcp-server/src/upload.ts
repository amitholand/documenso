import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { escapeHtml, renderPage, sendHtml } from './oauth.js';
import type { Sealer } from './seal.js';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const UPLOAD_LINK_TTL_SECONDS = 30 * 60;
const RESULT_TTL_MS = 60 * 60 * 1000;

export type UploadRecipient = {
  email: string;
  name?: string;
  role?: 'SIGNER' | 'APPROVER' | 'VIEWER' | 'CC' | 'ASSISTANT';
};

export type CreateDraftOptions = {
  token: string;
  title: string;
  fileName: string;
  pdf: Buffer;
  recipients: UploadRecipient[];
  subject?: string;
  message?: string;
};

export type DraftSummary = {
  documentId: number | null;
  envelopeId: string;
  title: string;
  status: string;
  editUrl: string | null;
  recipients: Array<{ tag: string; id: number; email: string; name: string; role: string; fields: number }>;
  fieldsPlaced: number;
  warnings: string[];
};

type UploadLinkPayload = {
  uploadId: string;
  documensoToken: string;
  title: string;
  recipients: UploadRecipient[];
  subject?: string;
  message?: string;
};

type UploadsOptions = {
  apiBase: string;
  publicUrl: string;
  mcpPath: string;
  sealer: Sealer;
};

/**
 * Creates draft documents from PDFs through POST /api/v2/envelope/create.
 * Documenso itself turns text tags such as {{SIGNATURE, r1}} into fields and
 * hides the tag text; r1 is recipients[0], r2 is recipients[1], and so on.
 * Drafts are never sent from here: sending stays a separate, explicit step.
 */
export const createUploads = ({ apiBase, publicUrl, mcpPath, sealer }: UploadsOptions) => {
  // Single-process state: replayed links and results only need to survive one
  // upload session, so losing them on restart is acceptable.
  const usedUploadIds = new Map<string, number>();
  const results = new Map<string, { at: number; summary: DraftSummary }>();
  const uploadPathPrefix = `${mcpPath}/upload/`;

  const createDraft = async ({
    token,
    title,
    fileName,
    pdf,
    recipients,
    subject,
    message,
  }: CreateDraftOptions): Promise<DraftSummary> => {
    if (!isPdf(pdf)) {
      throw new Error('The file is not a PDF. Export it as PDF first (DOCX conversion is not enabled).');
    }

    if (pdf.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error(`The PDF is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024}MB.`);
    }

    const meta = Object.fromEntries(
      Object.entries({ subject, message }).filter(([, value]) => value !== undefined && value !== ''),
    );

    const payload = {
      title,
      type: 'DOCUMENT',
      // Order matters: Documenso maps tag r1 to recipients[0], r2 to recipients[1], ...
      recipients: recipients.map((recipient) => ({
        email: recipient.email,
        name: recipient.name ?? '',
        role: recipient.role ?? 'SIGNER',
      })),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };

    const form = new FormData();
    form.set('payload', JSON.stringify(payload));
    form.append('files', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), safeFileName(fileName));

    const created = await fetch(`${apiBase}/envelope/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      body: form,
    });

    const createdText = await created.text();

    if (!created.ok) {
      throw new Error(`Documenso rejected the upload (${created.status}): ${extractMessage(createdText)}`);
    }

    const { id: envelopeId } = JSON.parse(createdText) as { id: string };

    const envelopeResponse = await fetch(`${apiBase}/envelope/${encodeURIComponent(envelopeId)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });

    if (!envelopeResponse.ok) {
      throw new Error(`Draft ${envelopeId} was created but could not be read back (${envelopeResponse.status}).`);
    }

    return summarizeEnvelope(
      (await envelopeResponse.json()) as Envelope,
      recipients.map((recipient) => recipient.email.toLowerCase()),
      publicUrl,
    );
  };

  const createUploadLink = (options: Omit<UploadLinkPayload, 'uploadId'>) => {
    const uploadId = randomUUID();
    const token = sealer.seal<UploadLinkPayload>('upload', { ...options, uploadId }, UPLOAD_LINK_TTL_SECONDS);

    return {
      uploadId,
      url: `${publicUrl}${uploadPathPrefix}${token}`,
      expiresInMinutes: UPLOAD_LINK_TTL_SECONDS / 60,
    };
  };

  const getResult = (uploadId: string) => {
    pruneExpired();

    return results.get(uploadId)?.summary ?? null;
  };

  /** Returns true when the request was for an upload page and has been answered. */
  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!url.pathname.startsWith(uploadPathPrefix)) {
      return false;
    }

    const link = sealer.unseal<UploadLinkPayload>('upload', url.pathname.slice(uploadPathPrefix.length));

    if (!link) {
      sendHtml(res, 410, renderPage({ title: 'Link expired', message: 'Ask Claude for a new upload link.' }));
      return true;
    }

    if (usedUploadIds.has(link.uploadId)) {
      sendHtml(
        res,
        410,
        renderPage({
          title: 'Already uploaded',
          message: 'This link was already used. Go back to Claude, or ask it for a new link.',
        }),
      );
      return true;
    }

    if (req.method === 'GET') {
      sendHtml(res, 200, renderUploadForm(link));
      return true;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST' }).end();
      return true;
    }

    const contentLength = Number(req.headers['content-length'] ?? 0);

    if (contentLength > MAX_UPLOAD_BYTES + 64 * 1024) {
      sendHtml(res, 413, renderUploadForm(link, 'That file is larger than 25MB.'));
      return true;
    }

    let file: File | null = null;

    try {
      const form = await new Request('http://upload.local', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body: Readable.toWeb(limitStream(req, MAX_UPLOAD_BYTES + 64 * 1024)) as ReadableStream,
        duplex: 'half',
      } as RequestInit).formData();

      const value = form.get('file');
      file = value instanceof File ? value : null;
    } catch {
      sendHtml(res, 400, renderUploadForm(link, 'The upload could not be read. Try again.'));
      return true;
    }

    if (!file || file.size === 0) {
      sendHtml(res, 400, renderUploadForm(link, 'Choose a PDF file first.'));
      return true;
    }

    // Claim the link before the slow call so a double submit can't create two drafts.
    usedUploadIds.set(link.uploadId, Date.now());

    try {
      const summary = await createDraft({
        token: link.documensoToken,
        title: link.title,
        fileName: file.name,
        pdf: Buffer.from(await file.arrayBuffer()),
        recipients: link.recipients,
        subject: link.subject,
        message: link.message,
      });

      results.set(link.uploadId, { at: Date.now(), summary });
      sendHtml(res, 200, renderUploadDone(summary));
    } catch (err) {
      usedUploadIds.delete(link.uploadId);
      sendHtml(res, 400, renderUploadForm(link, err instanceof Error ? err.message : 'Upload failed.'));
    }

    return true;
  };

  const pruneExpired = () => {
    const cutoff = Date.now() - RESULT_TTL_MS;

    for (const [id, entry] of results) {
      if (entry.at < cutoff) {
        results.delete(id);
      }
    }

    for (const [id, at] of usedUploadIds) {
      if (at < cutoff) {
        usedUploadIds.delete(id);
      }
    }
  };

  return { createDraft, createUploadLink, getResult, handle };
};

type Envelope = {
  id: string;
  secondaryId?: string;
  title: string;
  status: string;
  team?: { url: string };
  recipients: Array<{ id: number; email: string; name: string; role: string; signingOrder: number | null }>;
  fields: Array<{ recipientId: number; type: string }>;
};

const summarizeEnvelope = (envelope: Envelope, orderedEmails: string[], publicUrl: string): DraftSummary => {
  const documentIdMatch = /^document_(\d+)$/.exec(envelope.secondaryId ?? '');
  const documentId = documentIdMatch ? Number(documentIdMatch[1]) : null;

  const recipients = [...envelope.recipients]
    .sort((a, b) => rank(a.email, orderedEmails) - rank(b.email, orderedEmails))
    .map((recipient, index) => ({
      tag: `r${index + 1}`,
      id: recipient.id,
      email: recipient.email,
      name: recipient.name,
      role: recipient.role,
      fields: envelope.fields.filter((field) => field.recipientId === recipient.id).length,
    }));

  const warnings: string[] = [];

  if (envelope.fields.length === 0) {
    warnings.push(
      'No fields were placed: the PDF has no {{...}} tags (or it is a scanned image). Add tags and upload again, or place fields in the Documenso editor.',
    );
  }

  for (const recipient of recipients) {
    if (recipient.role === 'SIGNER' && recipient.fields === 0 && envelope.fields.length > 0) {
      warnings.push(`${recipient.tag} (${recipient.email}) has no fields, so they would have nothing to sign.`);
    }
  }

  return {
    documentId,
    envelopeId: envelope.id,
    title: envelope.title,
    status: envelope.status,
    editUrl: envelope.team?.url && documentId ? `${publicUrl}/t/${envelope.team.url}/documents/${documentId}` : null,
    recipients,
    fieldsPlaced: envelope.fields.length,
    warnings,
  };
};

const rank = (email: string, orderedEmails: string[]) => {
  const index = orderedEmails.indexOf(email.toLowerCase());

  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
};

const isPdf = (buffer: Buffer) => buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));

const safeFileName = (name: string) => {
  const base = name.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'document';

  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
};

const extractMessage = (text: string) => {
  try {
    const parsed = JSON.parse(text) as { message?: string };

    return parsed.message ?? text.slice(0, 500);
  } catch {
    return text.slice(0, 500);
  }
};

const limitStream = (source: IncomingMessage, maxBytes: number) => {
  let seen = 0;

  return Readable.from(
    (async function* () {
      for await (const chunk of source) {
        seen += (chunk as Buffer).length;

        if (seen > maxBytes) {
          throw new Error('Upload too large');
        }

        yield chunk as Buffer;
      }
    })(),
  );
};

const renderUploadForm = (link: UploadLinkPayload, error?: string) =>
  renderPage({
    title: 'Upload document',
    message: `Upload the PDF for <b>${escapeHtml(link.title)}</b>. It will be created as a <b>draft</b> for ${link.recipients
      .map((recipient, index) => `<code>r${index + 1}</code> ${escapeHtml(recipient.name || recipient.email)}`)
      .join(', ')}. Nothing is sent yet.`,
    form: `<form method="post" enctype="multipart/form-data">
      <label for="file">PDF file (max 25MB)</label>
      <input id="file" name="file" type="file" accept="application/pdf,.pdf" required>
      <p class="hint">Boxes are placed where the PDF contains tags such as <code>{{SIGNATURE, r1}}</code> or <code>{{DATE, r2}}</code>.</p>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
      <button type="submit">Upload</button>
    </form>`,
  });

const renderUploadDone = (summary: DraftSummary) =>
  renderPage({
    title: 'Draft created',
    message: `<b>${escapeHtml(summary.title)}</b> is a draft with ${summary.fieldsPlaced} field(s). ${
      summary.warnings.length > 0
        ? `<span class="error">${summary.warnings.map(escapeHtml).join(' ')}</span>`
        : 'You can go back to Claude now.'
    }`,
  });
