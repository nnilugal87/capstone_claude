#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  adfToText,
  redact,
  requestJson,
  SdlcError,
  serviceBaseUrl,
  storageToText,
} from './clients.mjs';

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/;
export const REPO_PART_RE = /^[A-Za-z0-9_.-]+$/;
export const NUMERIC_ID_RE = /^\d+$/;
export const SPACE_KEY_RE = /^[A-Za-z0-9_~-]{1,255}$/;
export const MAX_RESULTS = 100;
export const DESCRIPTION_CHAR_LIMIT = 2000;
export const JIRA_ISSUE_FIELDS = 'summary,description,status,priority,issuetype,labels,comment,attachment';
export const CONFLUENCE_APPROVAL_MESSAGE = 'Confluence writes require explicit human approval (human_approved=true).';
export const GITHUB_APPROVAL_MESSAGE = 'GitHub writes require explicit human approval (human_approved=true).';

function guarded(fn, request) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      if (error instanceof SdlcError) throw new SdlcError(redact(error.message));
      throw new SdlcError(`${fn.name} failed unexpectedly (${error?.name || 'Error'}).`);
    }
  };
}

function nonEmpty(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new SdlcError(`${name} must not be empty.`);
  return value.trim();
}

function validateIssueKey(issueKey) {
  if (typeof issueKey !== 'string' || !ISSUE_KEY_RE.test(issueKey)) {
    throw new SdlcError('issue_key must look like PROJ-123 (uppercase project key, dash, number).');
  }
  return issueKey;
}

function validateRepo(owner, repo) {
  for (const [label, value] of [['owner', owner], ['repo', repo]]) {
    if (typeof value !== 'string' || !REPO_PART_RE.test(value) || value === '.' || value === '..') {
      throw new SdlcError(`${label} may contain only letters, digits, '_', '.' and '-'.`);
    }
  }
  return [owner, repo];
}

function validatePrNumber(number) {
  if (!Number.isInteger(number) || number < 1) throw new SdlcError('number must be a positive integer.');
  return number;
}

function validateNumericId(value, name) {
  const text = value === null || value === undefined ? '' : String(value);
  if (!NUMERIC_ID_RE.test(text)) throw new SdlcError(`${name} must be a numeric Confluence page id.`);
  return text;
}

function validateSpaceKey(spaceKey) {
  if (typeof spaceKey !== 'string' || !SPACE_KEY_RE.test(spaceKey)) {
    throw new SdlcError('space_key contains invalid characters.');
  }
  return spaceKey;
}

function clampLimit(value) {
  if (!Number.isFinite(value)) throw new SdlcError('limit must be a number.');
  return Math.max(1, Math.min(Math.trunc(value), MAX_RESULTS));
}

function expectObject(data, label) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SdlcError(`${label} returned an unexpected response.`);
  }
  return data;
}

function nestedName(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value.name ?? null : null;
}

function displayName(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value.displayName ?? null : null;
}

function cqlQuote(value) {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function pageUrl(data) {
  const links = data._links || {};
  return links.base && links.webui ? links.base + links.webui : null;
}

function prSummary(data) {
  return {
    number: data.number ?? null,
    title: data.title ?? null,
    state: data.state ?? null,
    draft: data.draft ?? null,
    html_url: data.html_url ?? null,
    head_ref: data.head?.ref ?? null,
    base_ref: data.base?.ref ?? null,
    merged: data.merged ?? null,
    mergeable_state: data.mergeable_state ?? null,
  };
}

export function createIntegrations({ request = requestJson } = {}) {
  const jiraGetIssue = guarded(async (issueKey) => {
    const key = validateIssueKey(issueKey);
    const data = expectObject(await request('jira', 'GET', `/rest/api/3/issue/${key}`, {
      params: { fields: JIRA_ISSUE_FIELDS },
    }), 'Jira');
    const fields = data.fields || {};
    const description = adfToText(fields.description);
    const comments = (fields.comment?.comments || []).map((comment) => ({
      author: displayName(comment.author),
      created: comment.created ?? null,
      body: adfToText(comment.body),
    }));
    const attachments = (fields.attachment || []).map((attachment) => attachment.filename ?? null);
    return {
      key: data.key ?? key,
      url: `${serviceBaseUrl('jira')}/browse/${key}`,
      summary: fields.summary ?? null,
      status: nestedName(fields.status),
      priority: nestedName(fields.priority),
      issue_type: nestedName(fields.issuetype),
      labels: fields.labels || [],
      description: description.slice(0, DESCRIPTION_CHAR_LIMIT),
      description_truncated: description.length > DESCRIPTION_CHAR_LIMIT,
      comments,
      attachments,
    };
  }, request);

  const jiraSearch = guarded(async (jql, maxResults = 25) => {
    const query = nonEmpty(jql, 'jql');
    const data = expectObject(await request('jira', 'POST', '/rest/api/3/search/jql', {
      jsonBody: {
        jql: query,
        maxResults: clampLimit(maxResults),
        fields: ['summary', 'status', 'issuetype'],
      },
    }), 'Jira');
    const base = serviceBaseUrl('jira');
    return (data.issues || []).map((issue) => {
      const fields = issue.fields || {};
      return {
        key: issue.key ?? null,
        url: issue.key ? `${base}/browse/${issue.key}` : null,
        summary: fields.summary ?? null,
        status: nestedName(fields.status),
        issue_type: nestedName(fields.issuetype),
      };
    });
  }, request);

  const confluenceGetPage = guarded(async (pageId) => {
    const id = validateNumericId(pageId, 'page_id');
    const data = expectObject(await request('confluence', 'GET', `/rest/api/content/${id}`, {
      params: { expand: 'body.storage,version,space' },
    }), 'Confluence');
    return {
      id: data.id ?? id,
      title: data.title ?? null,
      space_key: data.space?.key ?? null,
      version: data.version?.number ?? null,
      url: pageUrl(data),
      body_text: storageToText(data.body?.storage?.value || ''),
    };
  }, request);

  const confluenceSearch = guarded(async (cql, limit = 25) => {
    const query = nonEmpty(cql, 'cql');
    const data = expectObject(await request('confluence', 'GET', '/rest/api/content/search', {
      params: { cql: query, limit: clampLimit(limit) },
    }), 'Confluence');
    return (data.results || []).map((item) => ({
      id: item.id ?? null,
      title: item.title ?? null,
      type: item.type ?? null,
      space_key: item.space?.key ?? null,
      url: pageUrl(item),
    }));
  }, request);

  const confluenceUpsertPage = guarded(async (
    spaceKey,
    title,
    bodyStorageHtml,
    parentId = null,
    humanApproved = false,
  ) => {
    if (humanApproved !== true) throw new SdlcError(CONFLUENCE_APPROVAL_MESSAGE);
    const key = validateSpaceKey(spaceKey);
    const pageTitle = nonEmpty(title, 'title');
    const body = nonEmpty(bodyStorageHtml, 'body_storage_html');
    const parent = parentId !== null && parentId !== '' ? validateNumericId(parentId, 'parent_id') : null;
    const cql = `type=page AND space="${cqlQuote(key)}" AND title="${cqlQuote(pageTitle)}"`;
    const found = expectObject(await request('confluence', 'GET', '/rest/api/content/search', {
      params: { cql, limit: 2, expand: 'version' },
    }), 'Confluence');
    const matches = found.results || [];
    if (matches.length > 1) {
      throw new SdlcError('Multiple Confluence pages match this space and title; refusing to pick one.');
    }

    const storage = { storage: { value: body, representation: 'storage' } };
    let data;
    let action;
    if (matches.length === 1) {
      const current = matches[0];
      const pageId = validateNumericId(current.id, 'page id');
      const currentVersion = current.version?.number;
      if (!Number.isInteger(currentVersion)) throw new SdlcError('Confluence did not return the current page version.');
      data = await request('confluence', 'PUT', `/rest/api/content/${pageId}`, {
        jsonBody: {
          id: pageId,
          type: 'page',
          title: pageTitle,
          version: { number: currentVersion + 1 },
          body: storage,
        },
      });
      action = 'updated';
    } else {
      const payload = {
        type: 'page',
        title: pageTitle,
        space: { key },
        body: storage,
      };
      if (parent) payload.ancestors = [{ id: parent }];
      data = await request('confluence', 'POST', '/rest/api/content', { jsonBody: payload });
      action = 'created';
    }
    data = expectObject(data, 'Confluence');
    return {
      id: data.id ?? null,
      url: pageUrl(data),
      action,
      title: pageTitle,
      space_key: key,
      version: data.version?.number ?? null,
    };
  }, request);

  const githubGetPullRequest = guarded(async (owner, repo, number) => {
    const [validOwner, validRepo] = validateRepo(owner, repo);
    const validNumber = validatePrNumber(number);
    const data = expectObject(await request('github', 'GET', `/repos/${validOwner}/${validRepo}/pulls/${validNumber}`), 'GitHub');
    return prSummary(data);
  }, request);

  const githubCreatePullRequest = guarded(async (
    owner,
    repo,
    title,
    body,
    head,
    base,
    draft,
    humanApproved,
  ) => {
    if (humanApproved !== true) throw new SdlcError(GITHUB_APPROVAL_MESSAGE);
    const [validOwner, validRepo] = validateRepo(owner, repo);
    const pullTitle = nonEmpty(title, 'title');
    const headRef = nonEmpty(head, 'head');
    const baseRef = nonEmpty(base, 'base');
    const created = expectObject(await request('github', 'POST', `/repos/${validOwner}/${validRepo}/pulls`, {
      jsonBody: {
        title: pullTitle,
        body: body || '',
        head: headRef,
        base: baseRef,
        draft: Boolean(draft),
      },
    }), 'GitHub');
    const number = created.number;
    if (!Number.isInteger(number)) throw new SdlcError('GitHub did not return a pull request number.');
    const result = {
      number,
      html_url: created.html_url ?? null,
      state: created.state ?? null,
      verified: false,
    };
    try {
      const readback = expectObject(
        await request('github', 'GET', `/repos/${validOwner}/${validRepo}/pulls/${number}`),
        'GitHub',
      );
      result.verified = readback.number === number;
    } catch (error) {
      if (!(error instanceof SdlcError)) throw error;
      result.verify_error = `read-back failed: ${error.message}`;
    }
    return result;
  }, request);

  return {
    jira_get_issue: jiraGetIssue,
    jira_search: jiraSearch,
    confluence_get_page: confluenceGetPage,
    confluence_search: confluenceSearch,
    confluence_upsert_page: confluenceUpsertPage,
    github_get_pull_request: githubGetPullRequest,
    github_create_pull_request: githubCreatePullRequest,
  };
}

export const TOOL_NAMES = [
  'jira_get_issue', 'jira_search',
  'confluence_get_page', 'confluence_search', 'confluence_upsert_page',
  'github_get_pull_request', 'github_create_pull_request',
];

const TOOL_SCHEMAS = {
  jira_get_issue: { issue_key: z.string() },
  jira_search: { jql: z.string(), max_results: z.number().int().optional() },
  confluence_get_page: { page_id: z.union([z.string(), z.number()]) },
  confluence_search: { cql: z.string(), limit: z.number().int().optional() },
  confluence_upsert_page: {
    space_key: z.string(), title: z.string(), body_storage_html: z.string(),
    parent_id: z.union([z.string(), z.number()]).nullable().optional(),
    human_approved: z.boolean().optional(),
  },
  github_get_pull_request: { owner: z.string(), repo: z.string(), number: z.number().int() },
  github_create_pull_request: {
    owner: z.string(), repo: z.string(), title: z.string(), body: z.string(),
    head: z.string(), base: z.string(), draft: z.boolean(), human_approved: z.boolean(),
  },
};

const TOOL_DESCRIPTIONS = {
  jira_get_issue: 'Get a Jira issue: summary, status, priority, labels, plain-text description and comments, attachment names.',
  jira_search: 'Search Jira with JQL. Returns key, url, summary, status and issue type. max_results is capped at 100.',
  confluence_get_page: 'Get a Confluence page: title, space key, version number, url and plain-text body.',
  confluence_search: 'Search Confluence with CQL. Returns id, title, type, space key and url. limit is capped at 100.',
  confluence_upsert_page: 'Create or update a Confluence page by title in a space (idempotent). Requires human_approved=true. Never deletes.',
  github_get_pull_request: 'Get a pull request: number, title, state, draft, html_url, head/base refs, merged, mergeable_state.',
  github_create_pull_request: 'Open a pull request. Requires human_approved=true. Returns verified=true only after a read-back GET succeeds. Never merges.',
};

const TOOL_ARGUMENTS = {
  jira_get_issue: ['issue_key'],
  jira_search: ['jql', 'max_results'],
  confluence_get_page: ['page_id'],
  confluence_search: ['cql', 'limit'],
  confluence_upsert_page: ['space_key', 'title', 'body_storage_html', 'parent_id', 'human_approved'],
  github_get_pull_request: ['owner', 'repo', 'number'],
  github_create_pull_request: ['owner', 'repo', 'title', 'body', 'head', 'base', 'draft', 'human_approved'],
};

export function createMcpServer(integrations = createIntegrations()) {
  const server = new McpServer({ name: 'sdlc-integrations', version: '1.0.0' });
  for (const name of TOOL_NAMES) {
    server.registerTool(name, {
      description: TOOL_DESCRIPTIONS[name],
      inputSchema: TOOL_SCHEMAS[name],
    }, async (args) => {
      const result = await integrations[name](...TOOL_ARGUMENTS[name].map((argument) => args[argument]));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
  }
  return server;
}

export async function startMcpServer() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && new URL(import.meta.url).pathname.toLowerCase() === new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).pathname.toLowerCase()) {
  startMcpServer().catch(() => {
    process.stderr.write('sdlc-integrations MCP server failed to start.\n');
    process.exitCode = 1;
  });
}