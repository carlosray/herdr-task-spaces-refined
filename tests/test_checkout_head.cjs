const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../mods/better-sidebar-refined/git/checkouts.js'), 'utf8')
  .replace(/^import .*\n/gm, '').replace(/^export /gm, '');

function fixture(state, branchFile) {
  const calls = [];
  const readCheckout = vm.runInNewContext(source + '\nreadCheckout', {
    exec: async (cmd, args, opts) => {
      calls.push({cmd, args: [...args], ...opts});
      if (cmd === 'cat') return {code: branchFile ? 0 : 1, stdout: branchFile ?? ''};
      if (args.includes('--show-toplevel')) return {code: 0, stdout: '/main/linked\n/main/.git\n'};
      if (args.includes('symbolic-ref')) return state === 'attached'
        ? {code: 0, stdout: 'feature\n'} : {code: 1};
      if (args.includes('--git-path')) return {code: 0, stdout: '/git/rebase-merge/head-name\n/git/rebase-apply/head-name\n'};
      if (args.includes('--short')) return {code: 0, stdout: 'a1b2c3d4\n'};
      throw new Error('Unexpected Git query ' + args);
    },
  });
  return {readCheckout, calls};
}

test('rebase shows the original branch from the per-worktree Git state', async () => {
  const {readCheckout, calls} = fixture('detached', 'refs/heads/users/test/feature\n');
  const checkout = await readCheckout('/main/linked', 'ivm');
  assert.equal(checkout.branch, 'users/test/feature');
  assert.equal(checkout.rebasing, true);
  assert.deepEqual(calls.at(-1).args, ['/git/rebase-merge/head-name','/git/rebase-apply/head-name']);
  assert.ok(calls.every(call => call.on === 'ivm'));
});

test('a checkout of a commit displays the exact short SHA and has no branch', async () => {
  const {readCheckout} = fixture('detached');
  const checkout = await readCheckout('/main/linked', null);
  assert.equal(checkout.branch, null);
  assert.equal(checkout.detached, 'a1b2c3d4');
});

test('an attached checkout reads its ordinary branch without additional Git calls', async () => {
  const {readCheckout, calls} = fixture('attached');
  const checkout = await readCheckout('/main/linked', null);
  assert.equal(checkout.branch, 'feature');
  assert.equal(checkout.detached, undefined);
  assert.equal(calls.length, 2);
});
