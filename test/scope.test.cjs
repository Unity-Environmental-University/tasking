// Build first with npm run build, then run node --test test/scope.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { z } = require('zod');
const db = require('../dist/db');
const rhizome = require('../dist/rhizome');
const { registerTools } = require('../dist/server');

// Capture each CLI request in memory, then validate it with the schema
// registered by the actual tool. No HTTP server or database is needed.
function fixture(t, repo = '/fixture/project') {
  let params;
  t.mock.method(childProcess, 'execSync', () => repo);
  t.mock.method(global, 'fetch', async (_, options) => {
    params = JSON.parse(options.body).params;
    return { text: async () => '{"result":{}}' };
  });
  const tools = {};
  registerTools({
    tool(name, _description, fields, handler) {
      tools[name] = args => handler(z.object(fields).parse(args));
    }
  });
  t.mock.method(db.pool, 'query', async () => ({ rows: [] }));
  t.mock.method(db, 'logCall', async () => {});
  t.mock.method(db, 'getOncall', async () => null);
  t.mock.method(rhizome, 'onMove', async () => {});
  t.mock.method(rhizome, 'onAdd', async () => {});
  return async (...args) => {
    const cli = require.resolve('../dist/cli');
    const argv = process.argv;
    params = undefined;
    try {
      process.argv = [process.execPath, cli, ...args];
      delete require.cache[cli];
      require(cli);
    } finally {
      process.argv = argv;
    }
    assert.ok(params, 'CLI should submit a tool invocation');
    return tools[params.name](params.arguments);
  };
}

test('local and global set scope repeatedly, while mv still toggles', async t => {
  const run = fixture(t);
  const task = { id: 5, project: null };
  t.mock.method(db, 'setProject', async (id, project) => Object.assign(task, { id, project }));
  t.mock.method(db, 'moveTask', async (id, project) =>
    db.setProject(id, task.project === project ? null : project));

  for (const action of ['local', 'l', 'global', 'g']) {
    await run('5', action);
    assert.equal(task.project, action.startsWith('l') ? '/fixture/project' : null);
  }
  await run('mv', '5');
  assert.equal(task.project, '/fixture/project');
  await run('mv', '5');
  assert.equal(task.project, null);
});

test('an explicit local request outside a repo cannot make a task global', async t => {
  const run = fixture(t, '');
  t.mock.method(process, 'exit', code => { throw new Error('exit ' + code); });
  t.mock.method(console, 'error', () => {});
  await assert.rejects(run('5', 'local'), /exit 1/);
  await assert.rejects(run('add', '-l', 'draft'), /exit 1/);
  assert.equal(global.fetch.mock.callCount(), 0);
});

test('global overrides repo defaults and mentions without changing automatic scope', async t => {
  const run = fixture(t);
  let saved;
  t.mock.method(db, 'resolveBodyProject', async body =>
    body.includes('@global') ? 'global' : body.includes('@other') ? '/fixture/other' : null);
  t.mock.method(db, 'add', async (body, opts) => (saved = { body, ...opts }));

  await run('add', '@other', 'draft');
  assert.equal(saved.project, '/fixture/other');
  await run('add', '-l', '-c', '@other', 'draft');
  assert.equal(saved.project, '/fixture/project');
  assert.deepEqual(saved.tags, ['c']);
  await run('c', 'draft');
  assert.equal(saved.project, '/fixture/project');
  await run('h', '--global', '@other', 'draft');
  assert.equal(saved.project, null);
  assert.equal(saved.source, 'claude:hallie');
  await run('draft', '@other', '-g');
  assert.equal(saved.project, null);
  await run('c', '@global', 'draft');
  assert.equal(saved.project, null);
  for (const command of ['c', 'h', 'add']) {
    await run(command, '-g', '-A', '@other', 'draft');
    assert.equal(saved.project, null);
    assert.equal(saved.priority, 'A');
    assert.equal(saved.body, '@other draft');
  }
});
