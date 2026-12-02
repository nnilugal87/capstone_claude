import { Parser } from 'htmlparser2';

export const REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const SERVICE_LABELS = { jira: 'Jira', confluence: 'Confluence', github: 'GitHub' };
export const SECRET_ENV_VARS = ['JIRA_API_TOKEN', 'CONFLUENCE_API_TOKEN', 'GITHUB_TOKEN'];
export const REDACTED = '[REDACTED]';

export class SdlcError extends Error {}

function env(name) {
  return (process.env[name] || '').trim();
}

function firstSet(...names) {
  for (const name of names) {
    const value = env(name);
    if (value) return value;
  }
  throw new SdlcError(`Required environment variable ${names.join(' or ')} is not set.`);
}

function httpsUrl(name, value) {
  const normalized = value.replace(/\/+$/, '');
  if (!normalized.startsWith('https://')) {
    throw new SdlcError(`Environment variable ${name} must be an https:// URL.`);
  }
  return normalized;
}

export function serviceBaseUrl(service) {
  if (service === 'jira') return httpsUrl('JIRA_BASE_URL', firstSet('JIRA_BASE_URL'));
  if (service === 'confluence') return httpsUrl('CONFLUENCE_BASE_URL', firstSet('CONFLUENCE_BASE_URL'));
  if (service === 'github') return httpsUrl('GITHUB_API_URL', env('GITHUB_API_URL') || DEFAULT_GITHUB_API_URL);
  throw new SdlcError('Unknown service.');
}

export function basicCredentials(service) {
  if (service === 'jira') return [firstSet('JIRA_EMAIL'), firstSet('JIRA_API_TOKEN')];
  if (service === 'confluence') {
    return [firstSet('CONFLUENCE_EMAIL', 'JIRA_EMAIL'), firstSet('CONFLUENCE_API_TOKEN', 'JIRA_API_TOKEN')];
  }
  throw new SdlcError('Unknown service.');
}

export function requestHeaders(service) {
  if (service === 'github') {
    return {
      Authorization: `Bearer ${firstSet('GITHUB_TOKEN')}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }
  const [email, token] = basicCredentials(service);
  return {
    Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
    Accept: 'application/json',
  };
}

export function redact(text) {
  let output = String(text);
  for (const name of SECRET_ENV_VARS) {
    const secret = env(name);
    if (secret) output = output.replaceAll(secret, REDACTED);
  }
  return output;
}

export async function requestJson(service, method, requestPath, options = {}) {
  const label = SERVICE_LABELS[service];
  if (!label) throw new SdlcError('Unknown service.');
  const url = new URL(`${serviceBaseUrl(service)}${requestPath}`);
  for (const [key, value] of Object.entries(options.params || {})) {
    url.searchParams.set(key, String(value));
  }
  const headers = requestHeaders(service);
  const requestOptions = {
    method,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (options.jsonBody !== undefined) {
    headers['Content-Type'] = 'application/json';
    requestOptions.body = JSON.stringify(options.jsonBody);
  }

  let response;
  try {
    response = await (options.fetchImpl || globalThis.fetch)(url, requestOptions);
  } catch {
    throw new SdlcError(`${label} request failed: network error or timeout.`);
  }

  const status = response.status;
  if (status === 401 || status === 403) throw new SdlcError(`authentication or permission failure for ${label}.`);
  if (status === 404) throw new SdlcError(`${label} resource not found.`);
  if (status === 429) throw new SdlcError(`${label} request rate limited; retry later.`);
  if (status < 200 || status >= 300) throw new SdlcError(`${label} request failed with status ${status}.`);
  if (status === 204) return null;

  const responseText = await response.text();
  if (!responseText) return null;
  try {
    return JSON.parse(responseText);
  } catch {
    throw new SdlcError(`${label} returned a non-JSON response.`);
  }
}

function adfRender(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfRender).join('');
  if (!node || typeof node !== 'object') return '';

  const kind = node.type || '';
  const children = node.content || [];
  const attrs = node.attrs || {};
  if (kind === 'text') return String(node.text || '');
  if (kind === 'hardBreak') return '\n';
  if (kind === 'mention' || kind === 'emoji') return String(attrs.text || '');
  if (kind === 'rule') return '---\n\n';
  if (kind === 'heading') {
    const numericLevel = Number.parseInt(attrs.level ?? 1, 10);
    const level = Math.max(1, Math.min(Number.isNaN(numericLevel) ? 1 : numericLevel, 6));
    return `${'#'.repeat(level)} ${adfRender(children).trim()}\n\n`;
  }
  if (kind === 'paragraph') return `${adfRender(children).trim()}\n\n`;
  if (kind === 'codeBlock') return `${adfRender(children)}\n\n`;
  if (kind === 'blockquote') {
    const quoted = adfRender(children).trim();
    return `${quoted.split(/\r?\n/).map((line) => `> ${line}`).join('\n')}\n\n`;
  }
  if (kind === 'bulletList' || kind === 'orderedList') {
    return `${children.map((item, index) => {
      const marker = kind === 'orderedList' ? `${index + 1}.` : '-';
      return `${marker} ${adfRender(item).trim()}`;
    }).join('\n')}\n\n`;
  }
  if (kind === 'table') return `${adfRender(children)}\n`;
  if (kind === 'tableRow') return `${children.map((cell) => adfRender(cell).trim()).join(' | ')}\n`;
  if (kind === 'tableCell' || kind === 'tableHeader') return adfRender(children).trim();
  if (Object.hasOwn(node, 'text') && !children.length) return String(node.text);
  return adfRender(children);
}

export function adfToText(node) {
  return adfRender(node).replace(/\n{3,}/g, '\n\n').trim();
}

const BLOCK_TAGS = new Set([
  'p', 'br', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'ul', 'ol', 'pre', 'blockquote',
]);

export function storageToText(markup) {
  const parts = [];
  const parser = new Parser({
    onopentag(name) {
      if (BLOCK_TAGS.has(name)) parts.push('\n');
    },
    onclosetag(name) {
      if (BLOCK_TAGS.has(name)) parts.push('\n');
    },
    ontext(text) {
      parts.push(text);
    },
  }, { decodeEntities: true });
  parser.write(markup || '');
  parser.end();
  return parts.join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}