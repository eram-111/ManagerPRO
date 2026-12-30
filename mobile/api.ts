import { InspectionError, apiOrigin, read, request } from './data';
import type { HistoryEvent } from './work';
import type { EstimateAnalysis, EstimateReceipt, EstimateRequest, ReplyThread } from './Thread';
import {
  AiDraftRequestPayload, AiDraftResponse, EmailDraftState, EmailRequestError, ReconcileSendRequestPayload,
  ReconcileSendResult, SendEmailRequestPayload, requestSendEmailHttp, sendPayloadFingerprint,
} from './emailModel';
import { isOpaqueId } from './review';
import { createHttpSyncTransport, SyncTransportError } from './sync';

const id = encodeURIComponent;
const thread = (key: string) => '/replies/threads/' + id(key);
const message = (key: string, reply: string) => thread(key) + '/messages/' + id(reply);
const draft = (key: string) => '/mail/drafts/' + id(key);

type Artifact = { outputKey: string; filename: string; downloadPath: string; superseded: boolean };

export async function excelDownloads() {
  const { artifacts } = await read<{ artifacts: Artifact[] }>('/exports/artifacts');
  if (!Array.isArray(artifacts)) throw new Error('Invalid export list');
  return artifacts.filter(file => !file.superseded).reverse().map(file => {
    const { filename, outputKey, downloadPath } = file;
    if (!isOpaqueId(outputKey) || !outputKey.endsWith('.xlsx') || !isOpaqueId(filename) ||
        !filename.endsWith('.xlsx') || downloadPath !== '/v1/exports/artifacts/' + id(outputKey)) {
      throw new Error('Invalid workbook link');
    }
    return { filename, url: apiOrigin() + downloadPath };
  });
}

export const workApi = {
  async history(cursor: number) {
    const result = await read<{ events: HistoryEvent[] }>('/tasks/history?after=' + cursor + '&limit=100');
    if (!Array.isArray(result.events)) throw new Error('Unexpected task history');
    return result.events;
  },
  async readReplyIds() {
    const result = await read<{ replyIds: string[] }>('/replies/read-ids');
    if (!Array.isArray(result.replyIds) || !result.replyIds.every(isOpaqueId)) throw new Error('Unexpected read receipts');
    return result.replyIds;
  },
  async acknowledge(key: string, reply: string) {
    const receipt = await request<{ threadId: string; replyId: string; unread: boolean }>(
      message(key, reply) + '/read', 'POST', {});
    if (receipt.threadId !== key || receipt.replyId !== reply || receipt.unread !== false) {
      throw new Error('Unconfirmed read receipt');
    }
  },
  async thread(key: string, unitId: string) {
    const result = await read<ReplyThread>(thread(key));
    if (result.threadId !== key || result.unitId !== unitId || !Array.isArray(result.messages) ||
        !Array.isArray(result.lines)) throw new Error('Unexpected thread');
    return result;
  },
  analyze: (key: string, replyId: string) =>
    request<EstimateAnalysis>(message(key, replyId) + '/analyze', 'POST', {}),
  save: (key: string, body: EstimateRequest) =>
    request<EstimateReceipt>(thread(key) + '/estimates', 'POST', body),
};

// Older I2 builds lack the product routes. Keep pending operations retryable on
// a missing route, including DELETE, without masking a real resource 404.
export function phoneTransport(baseUrl: string, fetcher = globalThis.fetch) {
  const http = createHttpSyncTransport({ baseUrl, fetchImpl: async (url, init) => {
    const response = await fetcher(url, init);
    if (response.status === 404 && init?.method !== 'GET') {
      const error = await response.clone().json().catch(() => null);
      if (!error || /^The requested URL was not found/.test(error.error)) {
        throw new SyncTransportError('Server update required', { retryable: true });
      }
    }
    return response;
  } });
  return {
    ...http,
    async putInspection(key: string, body: Record<string, unknown>) {
      const saved = await http.putInspection(key, body);
      if (saved.inspectionId !== key || saved.unitId !== body.unitId || saved.tenancyId !== body.tenancyId ||
          saved.baselineId !== body.baselineId || saved.kind !== body.kind || saved.step !== body.step ||
          saved.revision !== Number(body.revision) + 1) {
        throw new SyncTransportError('Unconfirmed inspection save', { retryable: true });
      }
      return saved;
    },
    async finishInspection(key: string, body: Record<string, unknown>) {
      const receipt = await http.finishInspection(key, body);
      const hasLines = Array.isArray(body.selectedItemIds) && body.selectedItemIds.length > 0;
      if (receipt.inspectionId !== key || (receipt.revision !== undefined && receipt.revision !== body.revision) ||
          (hasLines ? !isOpaqueId(receipt.workOrderId) : receipt.workOrderId !== null)) {
        throw new SyncTransportError('Unconfirmed finish', { retryable: true });
      }
      return receipt;
    },
  };
}

export type Settings = Pick<Storage, 'getItem' | 'setItem'>;

type MailRecord = Pick<EmailDraftState, 'workOrderId' | 'inspectionId' | 'unitId' | 'threadId' |
  'replyTo' | 'revision' | 'recipientEmail' | 'subject' | 'body' | 'status'> & {
  draftId: string; contractorId: string; attachmentMediaIds: string[];
  pendingSendRequest?: {sendRequestId: string} | null;
};
type Write = { path: string; method: 'POST' | 'PUT'; body: Record<string, unknown> };
type Journal = { saved?: MailRecord; pending?: Write; fingerprint?: string };

const saveFirst = 'Save the email online and check the preview before continuing.';

// The local key survives P6 replacing the provisional work order ID. Persist
// each exact request before dispatch, even when a new process edits the text.
export function emailApi(storage: Settings, key: string, newId: () => string) {
  const journalKey = key + ':writes';
  const load = (): Journal => JSON.parse(storage.getItem(journalKey) ?? '{}');
  const persist = (journal: Journal) => storage.setItem(journalKey, JSON.stringify(journal));

  async function save(state: EmailDraftState, operationId: string) {
    const journal = load();
    const { workOrderId, unitLabel } = state;
    const contractorId = state.contractor.contractorId;
    async function write(op: Write) {
      journal.pending = op;
      persist(journal);
      let result: MailRecord;
      try {
        result = await request<MailRecord>(op.path, op.method, op.body);
      } catch (error) {
        if (error instanceof InspectionError && [400, 403, 404, 409, 413, 422].includes(error.status)) {
          delete journal.pending;
          persist(journal);
        }
        throw error;
      }
      if (result.unitId !== state.unitId || result.workOrderId !== workOrderId ||
          result.inspectionId !== state.inspectionId || result.contractorId !== contractorId ||
          !isOpaqueId(result.draftId) || !Number.isSafeInteger(result.revision) ||
          !Array.isArray(result.attachmentMediaIds) || (journal.saved &&
          (result.draftId !== journal.saved.draftId || result.revision !== journal.saved.revision + 1))) {
        throw new Error('Could not verify the saved email.');
      }
      journal.saved = result;
      delete journal.pending;
      delete journal.fingerprint;
      persist(journal);
      return result;
    }
    if (journal.pending) await write(journal.pending);
    let current = journal.saved ?? await write({
      path: '/mail/drafts', method: 'POST', body: { operationId: newId(), workOrderId, contractorId, unitLabel },
    });
    if (current.pendingSendRequest || current.status === 'sent') {
      throw new Error('Check the previous delivery before editing this email.');
    }
    if (state.draftId && state.draftId !== current.draftId) throw new Error('This email has changed.');
    for (const attachment of state.attachments) {
      if (current.attachmentMediaIds.includes(attachment.mediaId)) continue;
      const itemId = state.lines.find(line => attachment.itemIds.includes(line.itemId))?.itemId;
      if (!itemId || !attachment.verified) throw new Error('Upload the selected photo before saving.');
      current = await write({ path: draft(current.draftId) + '/photos', method: 'POST', body: {
        operationId: newId(), revision: current.revision, itemId, newMediaId: attachment.mediaId,
      } });
    }
    const changes = {
      recipientEmail: state.recipientEmail.trim(), subject: state.subject.trim(),
      body: state.body.replace(/\r\n?/g, '\n').trim(),
      attachmentMediaIds: state.attachments.map(a => a.mediaId),
    };
    const matches = (record: MailRecord) => record.recipientEmail === changes.recipientEmail &&
      record.subject === changes.subject && record.body === changes.body &&
      JSON.stringify(record.attachmentMediaIds) === JSON.stringify(changes.attachmentMediaIds);
    if (!matches(current)) current = await write({ path: draft(current.draftId), method: 'PUT',
      body: { operationId, revision: current.revision, ...changes } });
    if (!matches(current)) throw new Error('Saved email does not match the preview.');
    const ack = { draftId: current.draftId, threadId: current.threadId,
      replyTo: current.replyTo, revision: current.revision };
    journal.fingerprint = sendPayloadFingerprint({ ...state, ...ack });
    persist(journal);
    return ack;
  }

  async function suggest(input: AiDraftRequestPayload) {
    const journal = load();
    const current = journal.saved;
    if (journal.pending || !current || input.draftId !== current.draftId ||
        input.revision !== current.revision || current.workOrderId !== input.workOrderId ||
        current.contractorId !== input.contractorId ||
        input.mediaIds.some(mid => !current.attachmentMediaIds.includes(mid))) throw new Error(saveFirst);
    const response = await request<AiDraftResponse>(draft(current.draftId) + '/ai-draft', 'POST', {
      revision: input.revision, explicitRequest: true, applyToDraft: false, unitLabel: input.unitLabel,
    });
    if (response.revision === current.revision + 1) {
      current.revision = response.revision;
      delete journal.fingerprint;
      persist(journal);
    }
    return response;
  }

  async function send(input: SendEmailRequestPayload) {
    const journal = load();
    const saved = journal.saved;
    const snapshot = JSON.parse(storage.getItem(key) ?? 'null') as EmailDraftState | null;
    const body = input.body.replace(/\r\n?/g, '\n');
    if (!saved || !snapshot || journal.pending || saved.draftId !== input.draftId ||
        snapshot.pendingSendRequestId !== input.sendRequestId || snapshot.status !== 'sending' ||
        journal.fingerprint !== sendPayloadFingerprint(snapshot) ||
        saved.workOrderId !== input.workOrderId || saved.contractorId !== input.contractorId ||
        input.revision !== saved.revision || input.recipientEmail !== saved.recipientEmail ||
        input.subject !== saved.subject || body !== saved.body ||
        JSON.stringify(input.attachmentMediaIds) !== JSON.stringify(saved.attachmentMediaIds)) {
      throw new EmailRequestError(saveFirst, { status: 422, deliveryState: 'failed' });
    }
    const receipt = await requestSendEmailHttp(apiOrigin(), saved.draftId, { ...input, body });
    if (receipt.deliveryState === 'sent') {
      saved.status = 'sent';
      persist(journal);
    }
    return receipt;
  }

  async function reconcile(input: ReconcileSendRequestPayload) {
    const journal = load();
    const current = journal.saved;
    if (!current || input.draftId !== current.draftId || input.workOrderId !== current.workOrderId) {
      throw new Error('Check the saved draft before retrying.');
    }
    const result = await request<ReconcileSendResult>(draft(current.draftId) + '/reconcile', 'POST',
      { sendRequestId: input.sendRequestId });
    if (result.deliveryState === 'sent') {
      current.status = 'sent';
      persist(journal);
    }
    return result;
  }
  return { save, suggest, send, reconcile };
}
