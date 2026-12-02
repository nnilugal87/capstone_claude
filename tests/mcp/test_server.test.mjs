import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CONFLUENCE_APPROVAL_MESSAGE,
  createIntegrations,
  GITHUB_APPROVAL_MESSAGE,
  TOOL_NAMES,
  createMcpServer,
} from '../../mcp/sdlc_integrations/server.mjs';
import { SdlcError } from '../../mcp/sdlc_integrations/clients.mjs';

const envNames = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'CONFLUENCE_BASE_URL', 'GITHUB_TOKEN'];

async function withEnvironment(callback) {
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    JIRA_BASE_URL: 'https://your-site.example.test',
    JIRA_EMAIL: 'user@example.test',
    JIRA_API_TOKEN: 'test-jira-secret',
    CONFLUENCE_BASE_URL: 'https://your-site.example.test/wiki',
    GITHUB_TOKEN: 'test-github-secret',
  });
  try {
    return await callback();
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

function mockRequest(handler) {
  const seen = [];
  return {
    seen,
    request: async (service, method, requestPath, options = {}) => {
      const request = { service, method, path: requestPath, ...options };
      seen.push(request);
      return handler(request);
    },
  };
}

test('exports exactly the expected safe tool surface', () => {
  assert.deepEqual(TOOL_NAMES, [
    'jira_get_issue', 'jira_search', 'confluence_get_page', 'confluence_search',
    'confluence_upsert_page', 'github_get_pull_request', 'github_create_pull_request',
  ]);
  for (const forbidden of ['merge', 'delete', 'force', 'issue_write', 'create_issue']) {
    assert.equal(TOOL_NAMES.some((name) => name.includes(forbidden)), false);
  }
});

test('Jira get and search return normalized issue data and cap results', async () => {
  await withEnvironment(async () => {
    const mock = mockRequest((request) => request.method === 'GET'
      ? {
        key: 'ABC-1',
        fields: {
          summary: 'Login', status: { name: 'To Do' }, priority: { name: 'High' },
          issuetype: { name: 'Story' }, labels: ['auth'],
          description: { type: 'paragraph', content: [{ type: 'text', text: 'Desc' }] },
          comment: { comments: [{ author: { displayName: 'Ann' }, created: '2026-01-01', body: 'Hello' }] },
          attachment: [{ filename: 'spec.pdf' }],
        },
      }
      : { issues: [{ key: 'ABC-2', fields: { summary: 'S', status: { name: 'Done' } } }] });
    const tools = createIntegrations({ request: mock.request });
    const issue = await tools.jira_get_issue('ABC-1');
    assert.equal(issue.url, 'https://your-site.example.test/browse/ABC-1');
    assert.equal(issue.description, 'Desc');
    assert.equal(issue.comments[0].author, 'Ann');
    assert.deepEqual(issue.attachments, ['spec.pdf']);
    assert.equal(mock.seen[0].params.fields, 'summary,description,status,priority,issuetype,labels,comment,attachment');
    const results = await tools.jira_search('project = ABC', 500);
    assert.equal(mock.seen[1].jsonBody.maxResults, 100);
    assert.equal(results[0].key, 'ABC-2');
  });
});

test('rejects invalid Jira, Confluence, and GitHub inputs before requests', async () => {
  const mock = mockRequest(() => ({}));
  const tools = createIntegrations({ request: mock.request });
  await assert.rejects(tools.jira_get_issue('abc-1'), /issue_key/);
  await assert.rejects(tools.jira_search('  '), /jql must not be empty/);
  await assert.rejects(tools.confluence_get_page('bad-id'), /numeric Confluence page id/);
  await assert.rejects(tools.confluence_search('  '), /cql must not be empty/);
  await assert.rejects(tools.github_get_pull_request('bad owner', 'repo', 1), /owner may contain/);
  assert.equal(mock.seen.length, 0);
});

test('Confluence reads page data and refuses writes without approval', async () => {
  await withEnvironment(async () => {
    const mock = mockRequest(() => ({
      id: '42', title: 'Design', version: { number: 3 }, space: { key: 'ENG' },
      body: { storage: { value: '<p>Hello <b>world</b></p>' } },
      _links: { base: 'https://your-site.example.test/wiki', webui: '/spaces/ENG/pages/42' },
    }));
    const tools = createIntegrations({ request: mock.request });
    const page = await tools.confluence_get_page('42');
    assert.equal(page.space_key, 'ENG');
    assert.equal(page.version, 3);
    assert.equal(page.body_text, 'Hello world');
    assert.equal(page.url, 'https://your-site.example.test/wiki/spaces/ENG/pages/42');
    await assert.rejects(tools.confluence_upsert_page('ENG', 'T', '<p>x</p>'),
      (error) => error.message === CONFLUENCE_APPROVAL_MESSAGE);
    assert.equal(mock.seen.length, 1);
  });
});

test('Confluence upsert creates and updates idempotently without delete', async () => {
  await withEnvironment(async () => {
    const createMock = mockRequest((request) => request.method === 'GET'
      ? { results: [] }
      : { id: '99', version: { number: 1 }, _links: { base: 'https://your-site.example.test/wiki', webui: '/x/99' } });
    const created = await createIntegrations({ request: createMock.request })
      .confluence_upsert_page('ENG', 'New Page', '<p>x</p>', '10', true);
    assert.equal(createMock.seen[0].params.cql, 'type=page AND space="ENG" AND title="New Page"');
    assert.equal(createMock.seen[1].method, 'POST');
    assert.deepEqual(createMock.seen[1].jsonBody.ancestors, [{ id: '10' }]);
    assert.equal(created.action, 'created');

    const updateMock = mockRequest((request) => request.method === 'GET'
      ? { results: [{ id: '5', version: { number: 3 } }] }
      : { id: '5', version: { number: 4 } });
    const updated = await createIntegrations({ request: updateMock.request })
      .confluence_upsert_page('ENG', 'Same', '<p>new</p>', null, true);
    assert.equal(updateMock.seen[1].method, 'PUT');
    assert.equal(updateMock.seen[1].jsonBody.version.number, 4);
    assert.equal(updated.action, 'updated');
    assert.ok(updateMock.seen.every((request) => request.method !== 'DELETE'));
  });
});

test('Confluence upsert refuses ambiguous matches and malformed page versions', async () => {
  const multiple = mockRequest(() => ({ results: [{ id: '1' }, { id: '2' }] }));
  await assert.rejects(createIntegrations({ request: multiple.request })
    .confluence_upsert_page('ENG', 'T', '<p>x</p>', null, true), /Multiple Confluence pages/);
  const noVersion = mockRequest(() => ({ results: [{ id: '1', version: {} }] }));
  await assert.rejects(createIntegrations({ request: noVersion.request })
    .confluence_upsert_page('ENG', 'T', '<p>x</p>', null, true), /current page version/);
});

test('GitHub get and create preserve approval and read-back verification', async () => {
  await withEnvironment(async () => {
    const mock = mockRequest((request) => {
      if (request.method === 'POST') return { number: 7, state: 'open', html_url: 'https://github.example.test/pull/7' };
      return {
        number: 7, title: 'T', state: 'open', draft: false,
        html_url: 'https://github.example.test/pull/7', head: { ref: 'feat' },
        base: { ref: 'main' }, merged: false, mergeable_state: 'clean',
      };
    });
    const tools = createIntegrations({ request: mock.request });
    const summary = await tools.github_get_pull_request('o', 'r', 7);
    assert.equal(summary.head_ref, 'feat');
    await assert.rejects(tools.github_create_pull_request('o', 'r', 'T', 'B', 'feat', 'main', true, false),
      (error) => error.message === GITHUB_APPROVAL_MESSAGE);
    const created = await tools.github_create_pull_request('o', 'r', 'T', 'B', 'feat', 'main', true, true);
    assert.deepEqual(mock.seen.slice(-2).map((request) => request.method), ['POST', 'GET']);
    assert.equal(mock.seen.at(-2).jsonBody.draft, true);
    assert.equal(created.verified, true);
  });
});

test('GitHub create reports failed read-back without claiming verification', async () => {
  const mock = mockRequest((request) => {
    if (request.method === 'POST') return { number: 8, state: 'open' };
    throw new SdlcError('GitHub request failed with status 500.');
  });
  const result = await createIntegrations({ request: mock.request })
    .github_create_pull_request('o', 'r', 'T', 'B', 'feat', 'main', false, true);
  assert.equal(result.verified, false);
  assert.match(result.verify_error, /read-back failed/);
  assert.ok(!result.verify_error.includes('test-github-secret'));
});

test('registers tools with MCP and maps arguments by name, not input key order', async () => {
  const integrations = Object.fromEntries(TOOL_NAMES.map((name) => [name, async (...args) => args]));
  const server = createMcpServer(integrations);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'framework-test', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name), TOOL_NAMES);
    const result = await client.callTool({
      name: 'github_get_pull_request',
      arguments: { number: 7, repo: 'repo', owner: 'owner' },
    });
    assert.deepEqual(JSON.parse(result.content[0].text), ['owner', 'repo', 7]);
  } finally {
    await client.close();
    await server.close();
  }
});