import { addLedgerArtifacts, createConversation, createMessage } from '@inkeep/agents-core';
import { createTestProject } from '@inkeep/agents-core/db/test-manage-client';
import { jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import manageDbClient from '../../../data/db/manageDbClient';
import runDbClient from '../../../data/db/runDbClient';
import { getAnonJwtSecret } from '../../../domains/run/routes/auth';
import { env } from '../../../env';
import app from '../../../index';
import { makeRequest } from '../../utils/testRequest';
import { createTestTenantWithOrg } from '../../utils/testTenant';

const createTestWebClientApp = async ({
  tenantId,
  projectId,
  allowedDomains = ['help.customer.com'],
  defaultAgentId = 'test-agent',
}: {
  tenantId: string;
  projectId: string;
  allowedDomains?: string[];
  defaultAgentId?: string;
}) => {
  const createRes = await makeRequest(`/manage/tenants/${tenantId}/projects/${projectId}/apps`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'Test Web Client',
      type: 'web_client',
      defaultAgentId,
      config: {
        type: 'web_client',
        webClient: {
          allowedDomains,
          allowAnonymous: true,
        },
      },
    }),
  });

  expect(createRes.status).toBe(201);
  const body = await createRes.json();
  return body.data.app;
};

const getAnonymousSessionToken = async (appId: string, origin: string) => {
  const res = await app.request(`/run/auth/apps/${appId}/anonymous-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
    },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  return body.token as string;
};

const createTestConversation = async ({
  tenantId,
  projectId,
  userId,
  title,
  agentId = 'test-agent',
}: {
  tenantId: string;
  projectId: string;
  userId?: string;
  title?: string;
  agentId?: string;
}) => {
  const id = `conv-${crypto.randomUUID()}`;
  return createConversation(runDbClient)({
    id,
    tenantId,
    projectId,
    userId,
    agentId,
    title,
    activeSubAgentId: 'sub-agent-1',
    ref: { type: 'branch', name: 'main', hash: 'abc123' },
  });
};

describe('Run API - End-User Conversation History', () => {
  let originalSentinelKeyId: string | undefined;
  let originalSentinelKeySecret: string | undefined;
  let originalSentinelBaseUrl: string | undefined;

  beforeEach(() => {
    originalSentinelKeyId = env.INKEEP_SENTINEL_API_KEY_ID;
    originalSentinelKeySecret = env.INKEEP_SENTINEL_API_KEY_SECRET;
    originalSentinelBaseUrl = env.INKEEP_SENTINEL_BASE_URL;
    (env as Record<string, unknown>).INKEEP_SENTINEL_API_KEY_ID = undefined;
    (env as Record<string, unknown>).INKEEP_SENTINEL_API_KEY_SECRET = undefined;
    (env as Record<string, unknown>).INKEEP_SENTINEL_BASE_URL = undefined;
  });

  afterEach(() => {
    (env as Record<string, unknown>).INKEEP_SENTINEL_API_KEY_ID = originalSentinelKeyId;
    (env as Record<string, unknown>).INKEEP_SENTINEL_API_KEY_SECRET = originalSentinelKeySecret;
    (env as Record<string, unknown>).INKEEP_SENTINEL_BASE_URL = originalSentinelBaseUrl;
  });

  describe('GET /run/v1/conversations', () => {
    it('should return 401 when using bypass auth (no endUserId)', async () => {
      const res = await makeRequest('/run/v1/conversations');

      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).toContain('End-user authentication required');
    });

    it('should return conversations scoped to the end user', async () => {
      const tenantId = await createTestTenantWithOrg('conv-list-scoped');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({
        tenantId,
        projectId,
        defaultAgentId: 'test-agent',
      });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'My conversation',
      });
      await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'My second conversation',
      });
      await createTestConversation({
        tenantId,
        projectId,
        userId: 'other-user',
        title: 'Other user conversation',
      });
      await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Other app conversation',
        agentId: 'other-agent',
      });

      const res = await app.request('/run/v1/conversations', {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-inkeep-app-id': appId,
          'x-inkeep-agent-id': 'test-agent',
          Origin: 'https://help.customer.com',
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
      expect(body.data.every((c: any) => c.title !== 'Other user conversation')).toBe(true);
      expect(body.data.every((c: any) => c.title !== 'Other app conversation')).toBe(true);
    });

    it('should support pagination', async () => {
      const tenantId = await createTestTenantWithOrg('conv-list-paginated');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      for (let i = 0; i < 5; i++) {
        await createTestConversation({
          tenantId,
          projectId,
          userId: anonUserId,
          title: `Conversation ${i}`,
        });
      }

      const res = await app.request('/run/v1/conversations?page=1&limit=2', {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-inkeep-app-id': appId,
          'x-inkeep-agent-id': 'test-agent',
          Origin: 'https://help.customer.com',
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(5);
      expect(body.pagination.pages).toBe(3);
      expect(body.pagination.page).toBe(1);
      expect(body.pagination.limit).toBe(2);
    });

    it('should return empty list when user has no conversations', async () => {
      const tenantId = await createTestTenantWithOrg('conv-list-empty');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const res = await app.request('/run/v1/conversations', {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-inkeep-app-id': appId,
          'x-inkeep-agent-id': 'test-agent',
          Origin: 'https://help.customer.com',
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
      expect(body.pagination.total).toBe(0);
      expect(body.pagination.pages).toBe(0);
    });

    it('should return conversation fields correctly', async () => {
      const tenantId = await createTestTenantWithOrg('conv-list-fields');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Detailed conversation',
      });

      const res = await app.request('/run/v1/conversations', {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-inkeep-app-id': appId,
          'x-inkeep-agent-id': 'test-agent',
          Origin: 'https://help.customer.com',
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const conv = body.data[0];
      expect(conv.id).toBeDefined();
      expect(conv.agentId).toBe('test-agent');
      expect(conv.title).toBe('Detailed conversation');
      expect(conv.createdAt).toBeDefined();
      expect(conv.updatedAt).toBeDefined();
    });
  });

  describe('GET /run/v1/conversations/:conversationId', () => {
    const setupConversationWithMessages = async (tenantSuffix: string) => {
      const tenantId = await createTestTenantWithOrg(tenantSuffix);
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Test conversation',
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'user',
          content: { text: 'Hello, I need help' },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });
      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: { text: 'Sure, how can I help?' },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });
      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'system',
          content: { text: 'Internal routing note' },
          visibility: 'internal',
          messageType: 'chat',
        },
      });

      return { tenantId, projectId, appId, token, anonUserId, conv };
    };

    const makeAuthHeaders = (token: string, appId: string) => ({
      Authorization: `Bearer ${token}`,
      'x-inkeep-app-id': appId,
      'x-inkeep-agent-id': 'test-agent',
      Origin: 'https://help.customer.com',
    });

    it('should return conversation with user-facing messages', async () => {
      const { appId, token, conv } = await setupConversationWithMessages('conv-get-basic');

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(conv.id);
      expect(body.data.title).toBe('Test conversation');
      expect(body.data.agentId).toBe('test-agent');
      expect(body.data.createdAt).toBeDefined();
      expect(body.data.updatedAt).toBeDefined();
      expect(body.data.messages).toHaveLength(2);
      expect(body.data.messages[0].role).toBe('user');
      expect(body.data.messages[0].content).toBe('Hello, I need help');
      expect(body.data.messages[0].parts).toEqual([{ type: 'text', text: 'Hello, I need help' }]);
      expect(body.data.messages[1].role).toBe('assistant');
    });

    it('should not include internal messages', async () => {
      const { appId, token, conv } = await setupConversationWithMessages('conv-get-no-internal');

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const roles = body.data.messages.map((m: any) => m.role);
      expect(roles).not.toContain('system');
      expect(body.data.messages.every((m: any) => m.content !== 'Internal routing note')).toBe(
        true
      );
    });

    it('rejects fractional pages and limits for conversations and messages', async () => {
      const { appId, token, conv } = await setupConversationWithMessages('conv-pagination-invalid');

      for (const path of ['/run/v1/conversations', `/run/v1/conversations/${conv.id}`]) {
        for (const query of ['page=1.5', 'limit=1.5']) {
          const res = await app.request(`${path}?${query}`, {
            headers: makeAuthHeaders(token, appId),
          });
          expect(res.status, `${path}?${query}`).toBe(400);
        }
      }
    });

    it('returns all visible messages on a single page when the limit exceeds 100', async () => {
      const { tenantId, projectId, appId, token, conv } =
        await setupConversationWithMessages('conv-page-size');
      for (let index = 0; index < 99; index++) {
        await createMessage(runDbClient)({
          scopes: { tenantId, projectId },
          data: {
            id: `msg-${crypto.randomUUID()}`,
            conversationId: conv.id,
            role: 'user',
            content: { text: `Message ${index}` },
            visibility: 'user-facing',
            messageType: 'chat',
          },
        });
      }

      const res = await app.request(`/run/v1/conversations/${conv.id}?limit=200`, {
        headers: makeAuthHeaders(token, appId),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination).toEqual({ page: 1, limit: 200, total: 101, pages: 1 });
      expect(body.data.messages).toHaveLength(101);
    });

    it('should have pagination total matching visible message count', async () => {
      const { appId, token, conv } = await setupConversationWithMessages('conv-get-total');

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.messages).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
    });

    it('should return 404 for another users conversation', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-cross-user');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const otherUserConv = await createTestConversation({
        tenantId,
        projectId,
        userId: 'other-user-id',
        title: 'Other user conv',
      });

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const res = await app.request(`/run/v1/conversations/${otherUserConv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(404);
    });

    it('should return 404 for non-existent conversation', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-not-found');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');

      const res = await app.request('/run/v1/conversations/nonexistent-conv-id', {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(404);
    });

    it('should return 400 when requesting openai format', async () => {
      const { appId, token, conv } = await setupConversationWithMessages('conv-get-openai-err');

      const res = await app.request(`/run/v1/conversations/${conv.id}?format=openai`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toContain('OpenAI message format is not available yet');
    });

    it('should return 401 without end-user auth', async () => {
      const res = await makeRequest('/run/v1/conversations/some-conv-id');

      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).toContain('End-user authentication required');
    });

    it('should use first user message as title when title is null', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-title-fallback');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'user',
          content: { text: 'What is the weather like today?' },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.title).toBe('What is the weather like today?');
    });

    it('should return data parts from agent messages', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-data-parts');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Data parts conversation',
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Here is the result',
            parts: [
              { kind: 'text', text: 'Here is the result' },
              {
                kind: 'data',
                data: JSON.stringify({
                  type: 'artifact',
                  title: 'Code Example',
                  content: 'console.log("hello")',
                }),
              },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      expect(msg.content).toBe('Here is the result');
      expect(msg.parts).toHaveLength(2);
      expect(msg.parts[0]).toEqual({ type: 'text', text: 'Here is the result' });
      expect(msg.parts[1]).toEqual({
        type: 'data-component',
        data: { type: 'artifact', title: 'Code Example', content: 'console.log("hello")' },
      });
    });

    it('should return artifact data parts as data-artifact type', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-artifact-parts');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Artifact parts conversation',
      });

      const artifactId = 'art-123';
      const toolCallId = 'call-456';
      await addLedgerArtifacts(runDbClient)({
        scopes: { tenantId, projectId },
        contextId: conv.id,
        taskId: `task-${crypto.randomUUID()}`,
        toolCallId,
        artifacts: [
          {
            artifactId,
            name: 'Code Example',
            description: 'A code snippet',
            type: 'code',
            parts: [{ kind: 'data', data: { summary: { content: 'some artifact content' } } }],
            metadata: { artifactType: 'code' },
            createdAt: new Date().toISOString(),
          },
        ],
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Here is the artifact',
            parts: [
              { kind: 'text', text: 'Here is the artifact' },
              {
                kind: 'data',
                data: JSON.stringify({ artifactId, toolCallId }),
              },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      expect(msg.parts).toHaveLength(2);
      expect(msg.parts[1]).toEqual({
        type: 'data-artifact',
        data: {
          artifactId,
          toolCallId,
          name: 'Code Example',
          description: 'A code snippet',
          type: 'code',
          artifactSummary: { content: 'some artifact content' },
        },
      });
    });

    it('should strip internal tool_result artifacts but keep user-facing artifacts', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-strip-tool-result');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Internal artifact conversation',
      });

      const internalArtifactId = 'compress_tool_call_789';
      const internalToolCallId = 'call-internal';
      const userArtifactId = 'art-user-1';
      const userToolCallId = 'call-user';
      await addLedgerArtifacts(runDbClient)({
        scopes: { tenantId, projectId },
        contextId: conv.id,
        taskId: `task-${crypto.randomUUID()}`,
        toolCallId: internalToolCallId,
        artifacts: [
          {
            artifactId: internalArtifactId,
            name: 'Tool result',
            description: 'compressed to save context space',
            type: 'tool_result',
            parts: [{ kind: 'data', data: { summary: { content: 'internal plumbing' } } }],
            metadata: { artifactType: 'tool_result' },
            createdAt: new Date().toISOString(),
          },
        ],
      });
      await addLedgerArtifacts(runDbClient)({
        scopes: { tenantId, projectId },
        contextId: conv.id,
        taskId: `task-${crypto.randomUUID()}`,
        toolCallId: userToolCallId,
        artifacts: [
          {
            artifactId: userArtifactId,
            name: 'Code Example',
            description: 'A code snippet',
            type: 'code',
            parts: [{ kind: 'data', data: { summary: { content: 'visible content' } } }],
            metadata: { artifactType: 'code' },
            createdAt: new Date().toISOString(),
          },
        ],
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Here is your answer',
            parts: [
              { kind: 'text', text: 'Here is your answer' },
              {
                kind: 'data',
                data: JSON.stringify({
                  artifactId: internalArtifactId,
                  toolCallId: internalToolCallId,
                }),
              },
              {
                kind: 'data',
                data: JSON.stringify({ artifactId: userArtifactId, toolCallId: userToolCallId }),
              },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      // text + the user-facing artifact only; the tool_result artifact is stripped.
      expect(msg.parts).toHaveLength(2);
      const artifactParts = msg.parts.filter((p: { type: string }) => p.type === 'data-artifact');
      expect(artifactParts).toHaveLength(1);
      expect(artifactParts[0].data.type).toBe('code');
      expect(
        msg.parts.some(
          (p: { type: string; data?: { type?: string } }) =>
            p.type === 'data-artifact' && p.data?.type === 'tool_result'
        )
      ).toBe(false);
    });

    it('strips internal tool_result artifacts whose type lives only in the ledger column (no metadata.artifactType)', async () => {
      // Mirrors what the runtime actually persists: BaseCompressor/processArtifact
      // save the compressed artifact with `type: 'tool_result'` but metadata that
      // carries only toolCallId/toolName (no artifactType). The type signal must
      // survive a cold ledger read via the `type` column for suppression to work.
      const tenantId = await createTestTenantWithOrg('conv-get-strip-tool-result-no-meta');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Internal artifact conversation (no metadata.artifactType)',
      });

      const internalArtifactId = 'compress_search_toolu_realshape';
      const internalToolCallId = 'call-internal-realshape';
      await addLedgerArtifacts(runDbClient)({
        scopes: { tenantId, projectId },
        contextId: conv.id,
        taskId: `task-${crypto.randomUUID()}`,
        toolCallId: internalToolCallId,
        artifacts: [
          {
            artifactId: internalArtifactId,
            name: 'Tool result',
            description: 'compressed to save context space',
            type: 'tool_result',
            parts: [
              {
                kind: 'data',
                data: {
                  summary: {
                    note: 'Tool result from search-inkeep-docs - compressed to save context space',
                  },
                },
              },
            ],
            // No `metadata.artifactType` — exactly how the compressor persists it.
            metadata: { toolCallId: internalToolCallId, toolName: 'search-inkeep-docs' },
            createdAt: new Date().toISOString(),
          },
        ],
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Inkeep was founded in 2023.',
            parts: [
              { kind: 'text', text: 'Inkeep was founded in 2023.' },
              {
                kind: 'data',
                data: JSON.stringify({
                  artifactId: internalArtifactId,
                  toolCallId: internalToolCallId,
                }),
              },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      // Only the answer text remains; the compressed tool_result artifact is stripped.
      expect(msg.parts).toEqual([{ type: 'text', text: 'Inkeep was founded in 2023.' }]);
      expect(msg.parts.some((p: { type: string }) => p.type === 'data-artifact')).toBe(false);
    });

    it('should handle legacy type property for backward compatibility', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-legacy-type');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Legacy type conversation',
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Legacy response',
            parts: [
              { type: 'text', text: 'Legacy response' } as any,
              { type: 'data', data: JSON.stringify({ component: 'chart' }) } as any,
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      expect(msg.parts).toHaveLength(2);
      expect(msg.parts[0]).toEqual({ type: 'text', text: 'Legacy response' });
      expect(msg.parts[1]).toEqual({ type: 'data-component', data: { component: 'chart' } });
    });

    it('should return file parts from user messages', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-file-parts');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'File parts conversation',
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'user',
          content: {
            text: 'Check this image',
            parts: [
              { kind: 'text', text: 'Check this image' },
              { kind: 'file', data: 'base64data', metadata: { mimeType: 'image/png' } },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      expect(msg.parts).toHaveLength(2);
      expect(msg.parts[0]).toEqual({ type: 'text', text: 'Check this image' });
      expect(msg.parts[1]).toEqual({
        type: 'file',
        url: 'base64data',
        mediaType: 'image/png',
      });
    });

    it('should keep malformed JSON data as string', async () => {
      const tenantId = await createTestTenantWithOrg('conv-get-malformed-json');
      const projectId = 'default-project';
      await createTestProject(manageDbClient, tenantId, projectId);

      const appRecord = await createTestWebClientApp({ tenantId, projectId });
      const appId = appRecord.id;

      const token = await getAnonymousSessionToken(appId, 'https://help.customer.com');
      const secret = getAnonJwtSecret();
      const { payload } = await jwtVerify(token, secret);
      const anonUserId = payload.sub as string;

      const conv = await createTestConversation({
        tenantId,
        projectId,
        userId: anonUserId,
        title: 'Malformed JSON conversation',
      });

      await createMessage(runDbClient)({
        scopes: { tenantId, projectId },
        data: {
          id: `msg-${crypto.randomUUID()}`,
          conversationId: conv.id,
          role: 'agent',
          content: {
            text: 'Response with bad data',
            parts: [
              { kind: 'text', text: 'Response with bad data' },
              { kind: 'data', data: '{invalid json' },
            ],
          },
          visibility: 'user-facing',
          messageType: 'chat',
        },
      });

      const res = await app.request(`/run/v1/conversations/${conv.id}`, {
        headers: makeAuthHeaders(token, appId),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      const msg = body.data.messages[0];
      expect(msg.parts).toHaveLength(2);
      expect(msg.parts[1]).toEqual({ type: 'data-component', data: '{invalid json' });
    });
  });
});
