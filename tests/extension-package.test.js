'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const archive = path.join(root, 'TUW-v1.1.0.zip');
const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
  .trim()
  .split('\n');

function assertPackagedSource(file) {
  assert.ok(entries.includes(file), `File missing from ZIP: ${file}`);
  const packaged = execFileSync('unzip', ['-p', archive, file], { encoding: 'utf8' });
  assert.equal(packaged, fs.readFileSync(path.join(root, file), 'utf8'), `ZIP copy differs from source: ${file}`);
}

test('extension ZIP keeps manifest at its root and includes every referenced runtime file', () => {
  assertPackagedSource('manifest.json');
  assertPackagedSource('shared/workdesk-theme.css');
  assertPackagedSource('shared/workspace-transfer.js');

  const htmlFiles = ['popup.html', 'invoice.html'];
  for (const htmlFile of htmlFiles) {
    assertPackagedSource(htmlFile);
    const html = fs.readFileSync(path.join(root, htmlFile), 'utf8');
    for (const [, dependency] of html.matchAll(/(?:href|src)=["']([^"']+\.(?:css|js))["']/g)) {
      assertPackagedSource(dependency);
    }
  }

  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  assertPackagedSource('popup.js');
  for (const [, dependency] of popup.matchAll(/files:\s*\[['"]([^'"]+\.js)['"]\]/g)) {
    assertPackagedSource(dependency);
  }
  assertPackagedSource('invoice.js');
  assertPackagedSource('reference-content.js');

  const manifest = JSON.parse(execFileSync('unzip', ['-p', archive, 'manifest.json'], { encoding: 'utf8' }));
  assert.equal(manifest.version, '1.1.0');
});
