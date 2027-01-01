const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { appendJsFlags } = require('../src/main/js-flags');

// Electron の commandLine と同じく、同じ名前の前の値は上書きされる
function createCommandLine(value) {
  const switches = new Map(value === undefined ? [] : [['js-flags', value]]);
  return {
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) || '',
    appendSwitch: (name, next) => { switches.set(name, next); },
    value: () => switches.get('js-flags'),
  };
}

test('adds a V8 flag without losing the ones given at launch', () => {
  const empty = createCommandLine();
  appendJsFlags(empty, ['--optimize-for-size']);
  assert.equal(empty.value(), '--optimize-for-size');

  const existing = createCommandLine('--expose-gc,--max-old-space-size=512');
  appendJsFlags(existing, ['--optimize-for-size']);
  assert.equal(existing.value(), '--expose-gc,--max-old-space-size=512 --optimize-for-size');
});

test('keeps the given flags exactly as written, commas in a value included', () => {
  for (const given of ['--logfile=C:/logs/run,01.log', '--expose-gc  --logfile=C:/optimize-for-size,2.log,--trace-gc']) {
    const commandLine = createCommandLine(given);
    appendJsFlags(commandLine, ['--optimize-for-size']);
    assert.equal(commandLine.value(), `${given} --optimize-for-size`);
  }
  const already = createCommandLine('--logfile=C:/logs/run,01.log,--no-optimize-for-size');
  appendJsFlags(already, ['--optimize-for-size']);
  assert.equal(already.value(), '--logfile=C:/logs/run,01.log,--no-optimize-for-size');
});

test('keeps a flag the user already set or turned off', () => {
  for (const given of ['--optimize-for-size', '--optimize_for_size', '--no-optimize-for-size']) {
    const commandLine = createCommandLine(given);
    appendJsFlags(commandLine, ['--optimize-for-size']);
    assert.equal(commandLine.value(), given);
  }
});

test('the app sets the flag before Electron is ready and keeps hardware acceleration', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const applied = main.indexOf("appendJsFlags(app.commandLine, ['--optimize-for-size'])");
  assert.ok(applied >= 0 && applied < main.indexOf('app.whenReady()'));
  assert.doesNotMatch(main, /disableHardwareAcceleration/);
});
