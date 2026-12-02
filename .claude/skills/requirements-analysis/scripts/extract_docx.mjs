#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: true, trimValues: false });

function expandedPath(sourcePath) {
  const expanded = sourcePath === '~' || sourcePath.startsWith(`~${path.sep}`)
    ? path.join(os.homedir(), sourcePath.slice(1))
    : sourcePath;
  return fs.realpathSync(expanded);
}

export function sha256File(sourcePath) {
  return createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex');
}

function childEntries(node) {
  if (Array.isArray(node)) return node;
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => key.startsWith('@_') || key === '#text'
    ? []
    : Array.isArray(value) ? value.map((child) => ({ [key]: child })) : [{ [key]: value }]);
}

function elementName(entry) {
  return Object.keys(entry || {}).find((key) => key !== ':@' && !key.startsWith('@_'));
}

function paragraphText(paragraph) {
  const parts = [];
  function visit(node) {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [name, value] of Object.entries(node)) {
      if (name === '#text') continue;
      const localName = name.split(':').at(-1);
      if (localName === 't') {
        parts.push(Array.isArray(value) ? value.map((item) => item['#text'] || '').join('') : '');
      } else if (localName === 'tab') {
        parts.push('\t');
      } else if (localName === 'br' || localName === 'cr') {
        parts.push('\n');
      } else {
        visit(value);
      }
    }
  }
  visit(paragraph);
  return parts.join('').trim();
}

function readDocumentXml(sourcePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(sourcePath, { lazyEntries: true, autoClose: true }, (openError, zipFile) => {
      if (openError || !zipFile) {
        reject(new Error('Unable to read DOCX ZIP package.'));
        return;
      }
      let found = false;
      zipFile.on('error', () => reject(new Error('Unable to read DOCX ZIP package.')));
      zipFile.on('entry', (entry) => {
        if (entry.fileName !== 'word/document.xml') {
          zipFile.readEntry();
          return;
        }
        found = true;
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            reject(new Error('Unable to read DOCX main document.'));
            return;
          }
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', () => reject(new Error('Unable to read DOCX main document.')));
          stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
      });
      zipFile.on('end', () => {
        if (!found) reject(new Error("Entry 'word/document.xml' not found in DOCX package."));
      });
      zipFile.readEntry();
    });
  });
}

export async function extractMainDocument(sourcePath) {
  const documentXml = await readDocumentXml(sourcePath);
  const ordered = parser.parse(documentXml);
  let body;
  function findBody(nodes) {
    if (!Array.isArray(nodes)) return;
    for (const entry of nodes) {
      const name = elementName(entry);
      if (name?.split(':').at(-1) === 'body') {
        body = entry[name];
        return;
      }
      findBody(name ? entry[name] : null);
      if (body !== undefined) return;
    }
  }
  findBody(ordered);
  if (body === undefined) throw new Error('DOCX main document has no WordprocessingML body.');

  const paragraphs = [];
  function collectParagraphs(nodes) {
    if (!Array.isArray(nodes)) return;
    for (const entry of nodes) {
      const name = elementName(entry);
      if (name?.split(':').at(-1) === 'p') {
        const text = paragraphText(entry[name]);
        if (text) paragraphs.push(text);
      } else if (name) {
        collectParagraphs(entry[name]);
      }
    }
  }
  collectParagraphs(body);
  return paragraphs;
}

export async function extractDocx(sourcePath) {
  const resolved = expandedPath(sourcePath);
  if (!fs.statSync(resolved).isFile() || path.extname(resolved).toLowerCase() !== '.docx') {
    throw new Error('Error: supply an existing .docx file.');
  }
  const paragraphs = await extractMainDocument(resolved);
  return {
    sourceFile: resolved,
    sourceSha256: sha256File(resolved),
    paragraphs,
  };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1) {
    process.stderr.write('Usage: extract_docx.mjs <path-to-document.docx>\n');
    return 2;
  }
  try {
    const result = await extractDocx(argv[0]);
    process.stdout.write(`SOURCE_FILE: ${result.sourceFile}\n`);
    process.stdout.write(`SOURCE_SHA256: ${result.sourceSha256}\n`);
    process.stdout.write('SOURCE_TEXT_BEGIN\n');
    for (const paragraph of result.paragraphs) process.stdout.write(`${paragraph}\n`);
    process.stdout.write('SOURCE_TEXT_END\n');
    return 0;
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\//, '').replaceAll('/', path.sep)) {
  main().then((code) => { process.exitCode = code; });
}