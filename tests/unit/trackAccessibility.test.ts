/** @jest-environment jsdom */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import axe from 'axe-core';

it('tracking page has no WCAG A/AA axe violations in its default state', async () => {
  const html = readFileSync(join(process.cwd(), 'public', 'track.html'), 'utf8');
  document.open();
  document.write(html);
  document.close();
  const results = await axe.run(document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
  });
  expect(results.violations).toEqual([]);
});
