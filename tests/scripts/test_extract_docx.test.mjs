import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import yazl from 'yazl';
import { extractDocx, extractMainDocument, sha256File } from '../../.claude/skills/requirements-analysis/scripts/extract_docx.mjs';

const namespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

async function makeDocx(t, xml = `<w:document xmlns:w="${namespace}"><w:body>
  <w:p><w:r><w:t> Hello </w:t><w:tab/><w:t>world</w:t><w:br/><w:t>next</w:t></w:r></w:p>
  <w:p><w:r><w:t>   </w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell text</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-docx-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.docx');
  await new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from(xml), 'word/document.xml');
    zip.outputStream.pipe(fs.createWriteStream(source)).on('finish', resolve).on('error', reject);
    zip.end();
  });
  return source;
}

test('extracts ordered paragraphs including tabs, breaks, and nested table paragraphs', async (t) => {
  const source = await makeDocx(t);
  assert.deepEqual(await extractMainDocument(source), ['Hello \tworld\nnext', 'Cell text']);
  const result = await extractDocx(source);
  assert.equal(result.sourceFile, fs.realpathSync(source));
  assert.equal(result.sourceSha256, createHash('sha256').update(fs.readFileSync(source)).digest('hex'));
  assert.equal(sha256File(source), result.sourceSha256);
});

test('rejects missing, non-DOCX, and malformed document structures', async (t) => {
  await assert.rejects(extractDocx(path.join(os.tmpdir(), 'missing.docx')));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-invalid-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const textFile = path.join(directory, 'file.txt');
  fs.writeFileSync(textFile, 'text');
  await assert.rejects(extractDocx(textFile), /existing \.docx/);
  const noBody = await makeDocx(t, `<w:document xmlns:w="${namespace}"><w:settings/></w:document>`);
  await assert.rejects(extractMainDocument(noBody), /has no WordprocessingML body/);
});