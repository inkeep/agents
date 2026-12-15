import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t, prefix) {
  const root = mkdtempSync(path.join(tmpdir(), 'migration-lineage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, prefix);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'maintenance.auto',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_AUTHOR_NAME: 'Migration fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Migration fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
  const git = (args, options = {}) =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8', ...options });
  const write = (file, content) => {
    const destination = path.join(cwd, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  };
  const entry = (idx, tag) => ({ idx, version: '7', when: idx, tag, breakpoints: true });
  const journal = (target, entries) =>
    write(
      `packages/agents-core/drizzle/${target}/meta/_journal.json`,
      JSON.stringify({ version: '7', dialect: 'postgresql', entries })
    );
  const commit = () => {
    git(['add', '--all']);
    git(['commit', '--quiet', '-m', 'Fixture migrations']);
  };

  git(['init', '--quiet', '--initial-branch=main']);
  mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
  const checker = path.join(cwd, 'scripts/check-migration-lineage.mjs');
  copyFileSync(new URL('./check-migration-lineage.mjs', import.meta.url), checker);
  for (const target of ['manage', 'runtime']) {
    write(`packages/agents-core/drizzle/${target}/0000_initial.sql`, 'SELECT 1;\n');
    journal(target, [entry(0, '0000_initial')]);
  }
  commit();
  git(['branch', 'baseline']);

  return {
    git,
    write,
    journal,
    entry,
    commit,
    check: () =>
      spawnSync(process.execPath, [checker, '--base-ref', 'baseline'], {
        cwd,
        env,
        encoding: 'utf8',
      }),
  };
}

for (const prefix of ['', 'public/agents']) {
  const layout = prefix || 'standalone';
  for (const target of ['manage', 'runtime']) {
    test(`${layout}: accepts an appended ${target} migration`, (t) => {
      const f = fixture(t, prefix);
      f.write(`packages/agents-core/drizzle/${target}/0001_append.sql`, 'SELECT 2;\n');
      f.journal(target, [f.entry(0, '0000_initial'), f.entry(1, '0001_append')]);
      f.commit();
      const result = f.check();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Migration lineage is valid/);
    });

    test(`${layout}: rejects rewritten ${target} migration SQL`, (t) => {
      const f = fixture(t, prefix);
      f.write(`packages/agents-core/drizzle/${target}/0000_initial.sql`, 'SELECT 99;\n');
      f.commit();
      const result = f.check();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /existing migration '0000_initial.sql' was modified/);
    });

    test(`${layout}: rejects rewritten ${target} journal history`, (t) => {
      const f = fixture(t, prefix);
      f.journal(target, [{ ...f.entry(0, '0000_initial'), when: 99 }]);
      f.commit();
      const result = f.check();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /journal entry '0000_initial' was modified/);
    });
  }

  test(`${layout}: ignores unrelated changes exceeding the Git output buffer`, (t) => {
    const f = fixture(t, prefix);
    const blob = f.git(['hash-object', '-w', '--stdin'], { input: 'unrelated\n' }).trim();
    const names = Array.from(
      { length: 5000 },
      (_, index) => `unrelated/${index}-${'x'.repeat(220)}.txt`
    );
    f.git(['update-index', '--index-info'], {
      input: names.map((name) => `100644 ${blob}\t${name}\n`).join(''),
    });
    f.git(['commit', '--quiet', '-m', 'Unrelated changes']);
    const changed = f.git(['diff', '--name-only', 'baseline...HEAD'], {
      maxBuffer: 2 * 1024 * 1024,
    });
    assert.ok(Buffer.byteLength(changed) > 1024 * 1024);
    const result = f.check();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Skipping migration lineage check: no migration-related changes/);
  });
}
