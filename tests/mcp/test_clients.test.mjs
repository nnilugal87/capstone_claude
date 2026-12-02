import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adfToText,
  basicCredentials,
  requestHeaders,
  requestJson,
  SdlcError,
  serviceBaseUrl,
  storageToText,
} from '../../mcp/sdlc_integrations/clients.mjs';

const envNames = [
  'JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'CONFLUENCE_BASE_URL',
  'CONFLUENCE_EMAIL', 'CONFLUENCE_API_TOKEN', 'GITHUB_TOKEN', 'GITHUB_API_URL',
];

async function withEnvironment(values, callback) {
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  for (const name of envNames) delete process.env[name];
  Object.assign(process.env, values);
  try {
    return await callback();
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

function jiraEnvironment() {
  return {
    JIRA_BASE_URL: 'https://your-site.example.test',
    JIRA_EMAIL: 'user@example.test',
    JIRA_API_TOKEN: 'test-jira-secret',
    CONFLUENCE_BASE_URL: 'https://your-site.example.test/wiki',
    GITHUB_TOKEN: 'test-github-secret',
  };
}

test('validates service configuration and falls back to Jira credentials', async () => {
  await withEnvironment(jiraEnvironment(), () => {
    assert.deepEqual(basicCredentials('confluence'), ['user@example.test', 'test-jira-secret']);
    assert.equal(serviceBaseUrl('github'), 'https://api.github.com');
    assert.match(requestHeaders('github').Authorization, /^Bearer /);
  });
  await withEnvironment({}, () => {
    assert.throws(() => serviceBaseUrl('jira'), /JIRA_BASE_URL/);
    assert.throws(() => basicCredentials('jira'), /JIRA_EMAIL/);
  });
  await withEnvironment({ JIRA_BASE_URL: 'http://insecure.example.test' }, () => {
    assert.throws(() => serviceBaseUrl('jira'), /https:\/\//);
  });
});

test('sends authenticated requests with params and JSON body', async () => {
  await withEnvironment(jiraEnvironment(), async () => {
    let captured;
    const result = await requestJson('jira', 'POST', '/rest/api/3/search/jql', {
      params: { expand: 'fields' },
      jsonBody: { jql: 'project = ABC' },
      fetchImpl: async (url, options) => {
        captured = { url: String(url), options };
        return new Response('{"issues":[]}', { status: 200 });
      },
    });
    assert.deepEqual(result, { issues: [] });
    assert.equal(captured.url, 'https://your-site.example.test/rest/api/3/search/jql?expand=fields');
    assert.equal(captured.options.redirect, 'manual');
    assert.match(captured.options.headers.Authorization, /^Basic /);
    assert.equal(captured.options.body, '{"jql":"project = ABC"}');
  });
});

test('maps HTTP and network errors without returning response or secret contents', async () => {
  await withEnvironment(jiraEnvironment(), async () => {
    const cases = [
      [401, /authentication or permission failure/],
      [403, /authentication or permission failure/],
      [404, /not found/],
      [429, /rate limited/],
      [500, /status 500/],
      [302, /status 302/],
    ];
    for (const [status, message] of cases) {
      await assert.rejects(requestJson('jira', 'GET', '/issue', {
        fetchImpl: async () => new Response('test-jira-secret leaked', { status }),
      }), (error) => error instanceof SdlcError && message.test(error.message) && !error.message.includes('test-jira-secret'));
    }
    await assert.rejects(requestJson('jira', 'GET', '/issue', {
      fetchImpl: async () => { throw new Error('test-jira-secret'); },
    }), /network error or timeout/);
    await assert.rejects(requestJson('jira', 'GET', '/issue', {
      fetchImpl: async () => new Response('not json', { status: 200 }),
    }), /non-JSON response/);
    assert.equal(await requestJson('jira', 'GET', '/empty', {
      fetchImpl: async () => new Response(null, { status: 204 }),
    }), null);
  });
});

test('converts ADF and storage markup to readable text', () => {
  const adf = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Scope' }] },
      { type: 'paragraph', content: [
        { type: 'text', text: 'Hello ' },
        { type: 'mention', attrs: { text: '@Ann' } },
      ] },
      { type: 'bulletList', content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
      ] },
    ],
  };
  assert.equal(adfToText(adf), '## Scope\n\nHello @Ann\n\n- one\n- two');
  assert.equal(adfToText(null), '');
  assert.equal(adfToText('plain'), 'plain');
  const text = storageToText('<h1>Title</h1><p>Some <strong>bold</strong> text &amp; more</p>');
  assert.ok(!text.includes('<'));
  assert.match(text, /Title/);
  assert.match(text, /Some bold text & more/);
});