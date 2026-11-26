import { copyContext } from './fixtures/copy-context.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import Type from 'typebox';
import { Compile } from 'typebox/compile';
import { MipmuxRuntime, verifyBundle, verifyCurrentBundle } from '../src/index.js';
import type { CallerBuildRequest, CallerJobRequest, CallerPatch, CallerPrepareRequest } from '../src/contracts/caller-context.js';
import { scriptedProvider } from './fixtures/scripted-provider.js';
import { toolJSON } from './fixtures/tool-json.js';

const command = resolve('dist/cli/main.js');
const nativeExecutable = resolve(`native/.build/${process.platform}-${process.arch}/debug/MipmuxBridge`);
const git = process.env.MIPMUX_TEST_GIT ?? (process.platform === 'darwin' ? '/opt/homebrew/bin/git' : '/usr/bin/git');
const hostBudgetUnits = 200000;
const finalTask = 'Final investigation task for the recipient.';
const snapshotReply = Compile(Type.Object({ jobId: Type.String(), state: Type.String(), localSettled: Type.Boolean() }));
const failedReply = Compile(Type.Object({ jobId: Type.String(), state: Type.Literal('failed'), code: Type.String(),
  discovery: Type.Null() }));
const readyReply = Compile(Type.Object({ jobId: Type.String(), state: Type.Literal('ready'),
  bundle: Type.Object({ directory: Type.String() }) }));
const errorReply = Compile(Type.Object({ kind: Type.Literal('error'), code: Type.String() }));
const unsupportedEntryReply = Compile(Type.Object({ state: Type.Literal('failed'), code: Type.Literal('unsupportedComparisonEntry'),
  source: Type.Object({ root: Type.String(), path: Type.String() }) }));
const invalidRequestReply = Compile(Type.Object({ code: Type.Literal('invalidRequest'), message: Type.String() }));
const prepared = Compile(Type.Object({ kind: Type.Literal('ready'), directory: Type.String(),
  added: Type.Array(Type.Object({ kind: Type.String(), path: Type.Optional(Type.String()) })) }));

type Phase = 'finish' | 'hold' | 'fail';
/** What the scripted provider does next; `held` runs when a request is held. */
interface ScriptState { phase: Phase; held: () => void }

/** A Git root with a reviewed worktree change, a scripted discovery provider and a core-tools MCP configuration. */
async function fixture(t: TestContext) {
  const state: ScriptState = { phase: 'finish', held: () => {} };
  const provider = await scriptedProvider(() => {
    if (state.phase === 'hold') return { kind: 'hold', entered: () => state.held() };
    if (state.phase === 'fail') return { kind: 'error' };
    return { kind: 'text', text: 'Complete', stop: 'end_turn', tokens: 10 };
  });
  t.after(() => provider.close());
  const base = provider.directory, root = join(base, 'root'), out = join(base, 'out');
  await mkdir(root); await mkdir(out); await mkdir('test-output', { recursive: true });
  const run = (args: string[]) => execFileSync(git, args, { cwd: root, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  run(['init', '-q']); run(['config', 'user.name', 'Fixture']); run(['config', 'user.email', 'fixture@example.invalid']);
  const files = { 'plan.md': '# Plan\n\nKeep every evidence kind.\n', 'Full.swift': 'struct Full { let value: Int }\n',
    'Slice.txt': 'first\nsecond\nthird\n', 'Other.swift': 'struct Other {}\n' };
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  run(['add', '.']); run(['commit', '-qm', 'base']);
  await writeFile(join(root, 'Full.swift'), files['Full.swift'] + '// reviewed change\n');
  const options = { copyContext: copyContext(), cachePath: join(base, 'cache'), nativeExecutable, nativeEnvironment: {},
    terminationGraceMs: 100, contextBudgetUnits: hostBudgetUnits, defaultEnhancementMode: 'preserve' as const, credentialPaths: [],
    // The server and the verifying library runtime read the same user Git configuration, so their policies agree.
    git: { executable: git, userConfiguration: { home: base, xdgConfigHome: null } } };
  const config = join(base, 'config.json');
  await writeFile(config, JSON.stringify({ ...options, discovery: provider.config, defaultMaxOutputBytes: 100000 }));
  const connect = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [command, 'mcp', '--config', config], cwd: '/', stderr: 'pipe' });
    transport.stderr?.on('data', () => {});
    const client = new Client({ name: 'caller-context', version: '1' });
    t.after(() => client.close());
    await client.connect(transport);
    return client;
  };
  const workspace = { roots: [{ name: 'r', absolutePath: root }], outputRoot: out };
  return { state, provider, base, root, out, options, workspace, connect };
}

const build = (client: Client, args: CallerBuildRequest) => client.callTool({ name: 'context_builder', arguments: args });
const job = (client: Client, args: CallerJobRequest) => client.callTool({ name: 'context_job', arguments: args });
async function settle(client: Client, jobId: string) {
  for (;;) {
    const reply = toolJSON(await job(client, { op: 'wait', jobId, durationMs: 10000 }));
    if (snapshotReply.Parse(reply).localSettled) return reply;
  }
}
const started = async (client: Client, args: CallerBuildRequest) => {
  const reply = await build(client, args);
  assert.equal(reply.isError, false, JSON.stringify(reply));
  return snapshotReply.Parse(toolJSON(reply)).jobId;
};

test('compact core inputs publish and prepare complete required evidence', async t => {
  const f = await fixture(t), client = await f.connect();
  const runtime = new MipmuxRuntime({ ...f.options, cachePath: join(f.base, 'verification-cache') });
  t.after(() => runtime.close());
  const reviewPatch = { id: 'review', root: 'r', comparison: { kind: 'worktree', base: 'HEAD', includeUntracked: false } } satisfies CallerPatch;
  const evidence = {
    required: [{ root: 'r', path: 'plan.md' }, { root: 'r', path: 'Slice.txt', lines: [{ start: 2, end: 2 }] }],
    documents: [{ id: 'ledger', role: 'evidence', origin: 'fixture', text: 'PRIOR FINDING LEDGER\n' }],
    patches: [{ ...reviewPatch, paths: ['Full.swift'] }],
  } satisfies Pick<CallerBuildRequest, 'required' | 'documents' | 'patches'>;
  const defaults = readyReply.Parse(await settle(client, await started(client, { workspace: f.workspace, purpose: 'investigation',
    task: 'Collect the reviewed change', outputName: 'run-defaults', ...evidence })));
  const explicit = readyReply.Parse(await settle(client, await started(client, { workspace: f.workspace, purpose: 'investigation',
    task: 'Collect the reviewed change', outputName: 'run-explicit', ...evidence, copyPreset: 'standard', budgetUnits: 150000,
    enhancementMode: 'augment', patches: [reviewPatch] })));
  const savedDefaults = (await verifyBundle(defaults.bundle.directory)).manifest;
  const savedExplicit = (await verifyBundle(explicit.bundle.directory)).manifest;
  // Patches select the Review preset unless the caller names one; budget and enhancement come from the host unless overridden.
  assert.deepEqual([savedDefaults.request.copyPresetSelector, savedDefaults.request.budgetUnits, savedDefaults.request.enhancementMode],
    ['codeReview', hostBudgetUnits, 'preserve']);
  assert.deepEqual([savedExplicit.request.copyPresetSelector, savedExplicit.request.budgetUnits, savedExplicit.request.enhancementMode],
    ['standard', 150000, 'augment']);
  assert.deepEqual(savedDefaults.request.requiredSources, [{ kind: 'full', source: { root: 'r', path: 'plan.md' } },
    { kind: 'slices', source: { root: 'r', path: 'Slice.txt' }, ranges: [{ start: 2, end: 2, description: null }] }]);
  assert.deepEqual(savedDefaults.request.patches.map(patch => patch.kind === 'localPatch' ? [patch.comparison, patch.scope] : null), [[
    { kind: 'worktree', base: { kind: 'commit', ref: 'HEAD' }, includeUntracked: false }, { kind: 'paths', paths: ['Full.swift'] }]]);
  assert.deepEqual(savedExplicit.request.patches.map(patch => patch.kind === 'localPatch' ? patch.scope : null), [{ kind: 'all' }]);
  assert.deepEqual(savedDefaults.materials.map(material => material.kind === 'source'
    ? [material.selection.kind, material.selection.source.path, material.required] : [material.kind]).sort(),
    [['document'], ['full', 'plan.md', true], ['patch'], ['slices', 'Slice.txt', true]].sort());
  await verifyCurrentBundle(defaults.bundle.directory, runtime, new AbortController().signal);

  const prepare = (args: Omit<CallerPrepareRequest, 'workspace' | 'bundle' | 'prompt'>) => client.callTool({ name: 'context_prepare',
    arguments: { workspace: f.workspace, bundle: 'run-defaults', prompt: finalTask, ...args } });
  for (const edit of [{ remove: ['r/plan.md'] }, { demote: ['r/Slice.txt'] }]) {
    const refused = await prepare({ outputName: 'run-trimmed', ...edit });
    assert.equal(errorReply.Parse(toolJSON(refused)).code, 'invalidSelection');
  }
  const receipt = prepared.Parse(toolJSON(await prepare({ outputName: 'run-final', required: [{ root: 'r', path: 'Other.swift' }] })));
  assert.deepEqual(receipt.added.map(entry => entry.kind + ':' + entry.path), ['full:r/Other.swift']);
  const final = await verifyCurrentBundle(receipt.directory, runtime, new AbortController().signal);
  assert.equal(final.manifest.prompt, finalTask);
  assert(final.manifest.request.requiredSources.some(selection => selection.source.path === 'plan.md'));
  await writeFile('test-output/caller-context-proof.json', JSON.stringify({ defaults, explicit, receipt,
    requests: [savedDefaults.request, savedExplicit.request] }, null, 2) + '\n');
});

test('concurrent destination retries share one job and conflicts never start a second discovery', async t => {
  const f = await fixture(t), client = await f.connect();
  f.state.phase = 'hold';
  const held = new Promise<void>(resolve => { f.state.held = resolve; });
  const request = { workspace: f.workspace, purpose: 'investigation', task: 'Inspect the model', outputName: 'run-shared' } satisfies CallerBuildRequest;
  const spelled = { ...request, workspace: { ...f.workspace, exclusions: [] }, copyPreset: 'standard', budgetUnits: hostBudgetUnits,
    enhancementMode: 'preserve' } satisfies CallerBuildRequest;
  const [first, second] = await Promise.all([started(client, request), started(client, spelled)]);
  assert.equal(second, first);
  for (const conflicting of [{ ...request, task: 'A different task' },
    { ...request, workspace: { ...f.workspace, exclusions: [{ kind: 'prefix', root: 'r', path: 'Other.swift' }] } }] satisfies CallerBuildRequest[]) {
    const refused = await build(client, conflicting);
    assert.equal(refused.isError, true);
    assert.equal(errorReply.Parse(toolJSON(refused)).code, 'outputNameConflict');
  }
  // Invalid inputs that would widen scope or bypass the declaration are rejected rather than reinterpreted.
  for (const invalid of [{ ...request, outputName: 'run-paths', patches: [{ id: 'p', root: 'r', paths: [],
    comparison: { kind: 'staged', base: 'HEAD' } }] }, { workspaceId: 'w', requestId: 'r', request: { task: 'Old shape' } }]) {
    assert.equal((await client.callTool({ name: 'context_builder', arguments: invalid })).isError, true);
  }
  for (const misplaced of [{ op: 'cancel', jobId: first, durationMs: 0 }, { op: 'wait', jobId: first }]) {
    const refused = await client.callTool({ name: 'context_job', arguments: misplaced });
    assert.equal(refused.isError, true); assert.match(invalidRequestReply.Parse(toolJSON(refused)).message, /durationMs/);
  }
  await held;
  assert.equal(snapshotReply.Parse(toolJSON(await job(client, { op: 'status', jobId: first }))).localSettled, false);
  assert.equal(f.provider.requests.length, 1);
  const otherOutput = join(f.base, 'other-out'); await mkdir(otherOutput);
  const elsewhere = await started(client, { ...request, workspace: { ...f.workspace, outputRoot: otherOutput } });
  assert.notEqual(elsewhere, first);
  for (const jobId of [first, elsewhere]) await job(client, { op: 'cancel', jobId });
  f.state.phase = 'finish';
  const completed = await started(client, { ...request, outputName: 'run-complete' });
  readyReply.Parse(await settle(client, completed));
  await lstat(join(f.out, 'run-complete'));
  assert.equal(await started(client, { ...request, outputName: 'run-complete' }), completed);
  await writeFile('test-output/caller-context-retry-proof.json', JSON.stringify({ first, elsewhere, completed,
    providerRequests: f.provider.requests.length }, null, 2) + '\n');
});

test('terminal failures retain their destination key until connection closure', async t => {
  const f = await fixture(t), client = await f.connect();
  const request = { workspace: f.workspace, purpose: 'investigation', task: 'Inspect the model' } satisfies Omit<CallerBuildRequest, 'outputName'>;
  f.state.phase = 'fail';
  const failedJob = await started(client, { ...request, outputName: 'run-failed' });
  assert.equal(snapshotReply.Parse(await settle(client, failedJob)).state, 'failed');
  const requestsAfterFailure = f.provider.requests.length;
  assert.equal(await started(client, { ...request, outputName: 'run-failed' }), failedJob);
  assert.equal(f.provider.requests.length, requestsAfterFailure);
  f.state.phase = 'hold';
  const cancelledJob = await started(client, { ...request, outputName: 'run-cancelled' });
  await job(client, { op: 'cancel', jobId: cancelledJob });
  assert.equal(snapshotReply.Parse(await settle(client, cancelledJob)).state, 'cancelled');
  assert.equal(await started(client, { ...request, outputName: 'run-cancelled' }), cancelledJob);
  f.state.phase = 'finish';
  const retried = await started(client, { ...request, outputName: 'run-failed-2' });
  assert.notEqual(retried, failedJob);
  readyReply.Parse(await settle(client, retried));
  const stranger = await f.connect();
  const foreign = await job(stranger, { op: 'status', jobId: retried });
  assert.equal(errorReply.Parse(toolJSON(foreign)).code, 'unknownJob');
});

test('unchanged symlinks and submodules leave patches buildable, and a changed one names its path', async t => {
  const f = await fixture(t), client = await f.connect();
  const env = { PATH: '/usr/bin:/bin', HOME: f.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (args: string[], cwd = f.root) => execFileSync(git, args, { cwd, encoding: 'utf8', env });
  await mkdir(join(f.root, 'sub'));
  run(['init', '-q'], join(f.root, 'sub'));
  await writeFile(join(f.root, 'sub', 'inner.txt'), 'submodule content\n'); run(['add', 'inner.txt'], join(f.root, 'sub'));
  run(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'sub'], join(f.root, 'sub'));
  await symlink('plan.md', join(f.root, 'link.md'));
  run(['-c', 'advice.addEmbeddedRepo=false', 'add', 'link.md', 'sub']); run(['commit', '-qm', 'links']);
  const linked = run(['rev-parse', 'HEAD']).trim();
  await writeFile(join(f.root, 'Other.swift'), 'struct Other { let changed = true }\n');
  run(['add', 'Other.swift']); run(['commit', '-qm', 'other']);
  const changed = run(['rev-parse', 'HEAD']).trim();
  await writeFile(join(f.root, 'Slice.txt'), 'first\nstaged\nthird\n'); run(['add', 'Slice.txt']);
  await writeFile(join(f.root, 'New.txt'), 'untracked\n');
  const request = { workspace: f.workspace, purpose: 'review', task: 'Collect the change' } satisfies Omit<CallerBuildRequest, 'outputName'>;
  const comparisons = [{ kind: 'commits', base: linked, target: changed }, { kind: 'staged', base: 'HEAD' },
    { kind: 'worktree', base: 'HEAD', includeUntracked: true }] satisfies CallerPatch['comparison'][];
  const patched = [['Other.swift'], ['Slice.txt'], ['Full.swift', 'New.txt', 'Slice.txt']];
  for (const [index, comparison] of comparisons.entries()) {
    const ready = readyReply.Parse(await settle(client, await started(client, { ...request, outputName: `run-entries-${index}`,
      patches: [{ id: 'p', root: 'r', comparison }] })));
    const context = await readFile(join(ready.bundle.directory, 'context.md'), 'utf8');
    assert.deepEqual([...context.matchAll(/^diff --git a\/(\S+)/gm)].map(match => match[1]).sort(), patched[index]);
  }
  await unlink(join(f.root, 'link.md')); await symlink('Other.swift', join(f.root, 'link.md'));
  const retargeted = (outputName: string, comparison: CallerPatch['comparison']) => started(client, { ...request, outputName,
    patches: [{ id: 'p', root: 'r', comparison }] });
  const worktreeFailure = unsupportedEntryReply.Parse(await settle(client, await retargeted('run-retargeted-worktree',
    { kind: 'worktree', base: 'HEAD', includeUntracked: false })));
  assert.deepEqual(worktreeFailure.source, { root: 'r', path: 'link.md' });
  await writeFile(join(f.root, 'sub', 'inner.txt'), 'submodule changed\n'); run(['add', 'inner.txt'], join(f.root, 'sub'));
  run(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'sub changed'], join(f.root, 'sub'));
  run(['add', 'sub']); run(['commit', '-qm', 'bump submodule']);
  const commitFailure = unsupportedEntryReply.Parse(await settle(client, await retargeted('run-bumped-commits',
    { kind: 'commits', base: changed, target: 'HEAD' })));
  assert.deepEqual(commitFailure.source, { root: 'r', path: 'sub' });
});

for (const scenario of ['staged', 'commits'] as const) test(`added, retargeted, renamed and retyped symlinks produce complete applicable patches: ${scenario}`, async t => {
  const f = await fixture(t), client = await f.connect();
  const env = { PATH: '/usr/bin:/bin', HOME: f.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (args: string[], cwd = f.root) => execFileSync(git, args, { cwd, encoding: 'utf8', env });
  const outside = join(f.base, 'outside.txt');
  await writeFile(outside, 'OUTSIDE CONTENT MUST NOT BE READ\n');
  // Each path's base state and target state: a link target, or a regular file's text.
  type State = { readonly link: string } | { readonly text: string } | null;
  const states = {
    'links/broken': [null, { link: 'missing/target' }],
    'links/from-file': [{ text: 'regular\n' }, { link: 'plan.md' }],
    'links/new-name': [null, { link: 'plan.md' }],
    'links/old-name': [{ link: 'plan.md' }, null],
    'links/outside': [null, { link: outside }],
    'links/retarget': [{ link: 'plan.md' }, { link: 'Full.swift' }],
    'links/to-file': [{ link: 'plan.md' }, { text: 'now a file\n' }],
  } satisfies Record<string, readonly [State, State]>;
  const write = async (root: string, index: 0 | 1) => {
    for (const [path, sides] of Object.entries(states)) {
      const state = sides[index], destination = join(root, path);
      await lstat(destination).then(() => unlink(destination), () => undefined);
      if (state && 'link' in state) await symlink(state.link, destination);
      else if (state) await writeFile(destination, state.text);
    }
  };
  const check = async (root: string, index: 0 | 1) => {
    for (const [path, sides] of Object.entries(states)) {
      const state = sides[index], destination = join(root, path);
      if (!state) await assert.rejects(lstat(destination), { code: 'ENOENT' }, path);
      else if ('link' in state) assert.equal(await readlink(destination), state.link, path);
      else assert.equal(await readFile(destination, 'utf8'), state.text, path);
    }
  };
  await mkdir(join(f.root, 'links'));
  await write(f.root, 0);
  run(['add', '--', 'links']); run(['commit', '-qm', 'base links']);
  const base = run(['rev-parse', 'HEAD']).trim();
  await write(f.root, 1);
  run(['add', '--all', '--', 'links']);
  if (scenario === 'commits') run(['commit', '-qm', 'change links']);
  const index = await readFile(join(f.root, '.git/index')), head = run(['rev-parse', 'HEAD']);
  const comparison: CallerPatch['comparison'] = scenario === 'commits' ? { kind: 'commits', base, target: 'HEAD' } : { kind: 'staged', base };
  const result = await settle(client, await started(client, { workspace: f.workspace, purpose: 'review', task: 'Review the link changes',
    outputName: 'changed-links', patches: [{ id: 'p', root: 'r', comparison }] }));
  assert.equal(snapshotReply.Parse(result).state, 'ready', JSON.stringify(result));
  const directory = readyReply.Parse(result).bundle.directory;
  const record = (await verifyBundle(directory)).manifest.materials.find(material => material.kind === 'patch'); assert(record?.kind === 'patch');
  assert.deepEqual(record.receipt.coverage, Object.keys(states));
  assert.deepEqual(record.receipt.targets.map(target => target.path).filter(path => path in states), ['links/to-file']);
  const context = await readFile(join(directory, 'context.md'));
  const patch = Buffer.concat(record.spans.map(span => context.subarray(span.offset, span.offset + span.length)));
  assert(!patch.includes('OUTSIDE CONTENT MUST NOT BE READ'));
  const patchPath = join(f.base, 'changes.patch'); await writeFile(patchPath, patch);
  const applyRoot = join(f.base, 'apply'); await mkdir(join(applyRoot, 'links'), { recursive: true });
  run(['init', '-q'], applyRoot);
  await write(applyRoot, 0);
  run(['apply', '--check', patchPath], applyRoot); run(['apply', patchPath], applyRoot);
  await check(applyRoot, 1);
  run(['apply', '--reverse', '--check', patchPath], applyRoot); run(['apply', '--reverse', patchPath], applyRoot);
  await check(applyRoot, 0);
  assert.deepEqual(await readFile(join(f.root, '.git/index')), index); assert.equal(run(['rev-parse', 'HEAD']), head);
  assert.equal(await readFile(outside, 'utf8'), 'OUTSIDE CONTENT MUST NOT BE READ\n');
  const runtime = new MipmuxRuntime({ ...f.options, cachePath: join(f.base, 'verification-cache') });
  t.after(() => runtime.close());
  await verifyCurrentBundle(directory, runtime, new AbortController().signal);
  await writeFile(resolve(`test-output/symlink-changes-${scenario}.json`), JSON.stringify({ directory, patchPath, coverage: record.receipt.coverage }) + '\n');
});

for (const scenario of ['worktree', 'staged', 'commits'] as const) test(`removing a whole directory produces a complete applicable patch: ${scenario}`, async t => {
  const f = await fixture(t), client = await f.connect();
  const env = { PATH: '/usr/bin:/bin', HOME: f.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (args: string[], cwd = f.root) => execFileSync(git, args, { cwd, encoding: 'utf8', env });
  const files = { 'gone/a.txt': 'first\n', 'gone/nested/b.txt': 'second\n', 'gone/nested/.env': 'SECRET=MUST NOT APPEAR\n' };
  await mkdir(join(f.root, 'gone/nested'), { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(f.root, path), text);
  run(['add', '--', 'gone']); run(['commit', '-qm', 'directory']);
  const base = run(['rev-parse', 'HEAD']).trim();
  await rm(join(f.root, 'gone'), { recursive: true });
  if (scenario !== 'worktree') run(['add', '--all', '--', 'gone']);
  if (scenario === 'commits') run(['commit', '-qm', 'remove directory']);
  const comparison: CallerPatch['comparison'] = scenario === 'commits' ? { kind: 'commits', base, target: 'HEAD' }
    : scenario === 'staged' ? { kind: 'staged', base } : { kind: 'worktree', base, includeUntracked: true };
  const result = await settle(client, await started(client, { workspace: f.workspace, purpose: 'review', task: 'Review the removal',
    outputName: 'removed-directory', patches: [{ id: 'p', root: 'r', comparison }] }));
  assert.equal(snapshotReply.Parse(result).state, 'ready', JSON.stringify(result));
  const directory = readyReply.Parse(result).bundle.directory;
  const record = (await verifyBundle(directory)).manifest.materials.find(material => material.kind === 'patch'); assert(record?.kind === 'patch');
  assert.deepEqual(record.receipt.coverage.filter(path => path.startsWith('gone/')), ['gone/a.txt', 'gone/nested/b.txt']);
  assert.deepEqual(record.receipt.exclusions, ['gone/nested/.env']);
  const context = await readFile(join(directory, 'context.md'));
  const patch = Buffer.concat(record.spans.map(span => context.subarray(span.offset, span.offset + span.length)));
  assert(!patch.includes('MUST NOT APPEAR'));
  const removal = Buffer.from(patch.toString().split(/(?=^diff --git )/m).filter(part => part.startsWith('diff --git a/gone/')).join(''));
  const patchPath = join(f.base, 'removal.patch'); await writeFile(patchPath, removal);
  const applyRoot = join(f.base, 'apply'); await mkdir(join(applyRoot, 'gone/nested'), { recursive: true });
  run(['init', '-q'], applyRoot);
  await writeFile(join(applyRoot, 'gone/a.txt'), files['gone/a.txt']); await writeFile(join(applyRoot, 'gone/nested/b.txt'), files['gone/nested/b.txt']);
  run(['apply', '--check', patchPath], applyRoot); run(['apply', patchPath], applyRoot);
  await assert.rejects(lstat(join(applyRoot, 'gone/a.txt')), { code: 'ENOENT' });
  run(['apply', '--reverse', patchPath], applyRoot);
  assert.equal(await readFile(join(applyRoot, 'gone/nested/b.txt'), 'utf8'), files['gone/nested/b.txt']);
  const runtime = new MipmuxRuntime({ ...f.options, cachePath: join(f.base, 'verification-cache') });
  t.after(() => runtime.close());
  await verifyCurrentBundle(directory, runtime, new AbortController().signal);
  await writeFile(resolve(`test-output/directory-removal-${scenario}.json`), JSON.stringify({ directory, patchPath, coverage: record.receipt.coverage }) + '\n');
});

for (const scenario of ['worktree', 'staged', 'staged-worktree', 'commits'] as const) test(`deleted symlinks produce complete applicable patches: ${scenario}`, async t => {
  const f = await fixture(t), client = await f.connect();
  const env = { PATH: '/usr/bin:/bin', HOME: f.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (args: string[], cwd = f.root) => execFileSync(git, args, { cwd, encoding: 'utf8', env });
  const outside = join(f.base, 'outside.txt');
  await writeFile(outside, 'OUTSIDE CONTENT MUST NOT BE READ\n');
  const links = { 'codex/broken': 'pi/missing', 'codex/outside': outside };
  await mkdir(join(f.root, 'codex'));
  for (const [path, target] of Object.entries(links)) await symlink(target, join(f.root, path));
  run(['add', '.']); run(['commit', '-qm', 'links']);
  const base = run(['rev-parse', 'HEAD']).trim();
  for (const path of Object.keys(links)) await unlink(join(f.root, path));
  if (scenario !== 'worktree') run(['add', '--', 'codex']);
  if (scenario === 'commits') run(['commit', '-qm', 'delete links']);
  const index = await readFile(join(f.root, '.git/index')), head = run(['rev-parse', 'HEAD']);
  const comparison: CallerPatch['comparison'] = scenario === 'commits' ? { kind: 'commits', base, target: 'HEAD' }
    : scenario === 'staged' ? { kind: 'staged', base } : { kind: 'worktree', base, includeUntracked: true };
  const result = await settle(client, await started(client, { workspace: f.workspace, purpose: 'review', task: 'Review the link deletions',
    outputName: 'deleted-links', patches: [{ id: 'p', root: 'r', comparison }] }));
  assert.equal(snapshotReply.Parse(result).state, 'ready', JSON.stringify(result));
  const ready = readyReply.Parse(result), directory = ready.bundle.directory;
  const verified = await verifyBundle(directory);
  const record = verified.manifest.materials.find(material => material.kind === 'patch'); assert(record?.kind === 'patch');
  assert.deepEqual(record.receipt.coverage, Object.keys(links));
  assert(!record.receipt.targets.some(target => target.path in links));
  const context = await readFile(join(directory, 'context.md'));
  const patch = Buffer.concat(record.spans.map(span => context.subarray(span.offset, span.offset + span.length)));
  assert(!patch.includes('OUTSIDE CONTENT MUST NOT BE READ'));
  const patchPath = join(f.base, 'deletions.patch'); await writeFile(patchPath, patch);
  const applyRoot = join(f.base, 'apply'); await mkdir(join(applyRoot, 'codex'), { recursive: true });
  run(['init', '-q'], applyRoot);
  for (const [path, target] of Object.entries(links)) await symlink(target, join(applyRoot, path));
  run(['apply', '--check', patchPath], applyRoot); run(['apply', patchPath], applyRoot);
  for (const path of Object.keys(links)) await assert.rejects(lstat(join(applyRoot, path)), { code: 'ENOENT' });
  run(['apply', '--reverse', '--check', patchPath], applyRoot); run(['apply', '--reverse', patchPath], applyRoot);
  for (const [path, target] of Object.entries(links)) assert.equal(await readlink(join(applyRoot, path)), target);
  assert.deepEqual(await readFile(join(f.root, '.git/index')), index); assert.equal(run(['rev-parse', 'HEAD']), head);
  assert.equal(await readFile(outside, 'utf8'), 'OUTSIDE CONTENT MUST NOT BE READ\n');
  const runtime = new MipmuxRuntime({ ...f.options, cachePath: join(f.base, 'verification-cache') });
  t.after(() => runtime.close());
  await verifyCurrentBundle(directory, runtime, new AbortController().signal);
  if (comparison.kind === 'worktree') {
    await symlink(links['codex/broken'], join(f.root, 'codex/broken'));
    await assert.rejects(verifyCurrentBundle(directory, runtime, new AbortController().signal));
  }
  await writeFile(resolve(`test-output/symlink-deletion-${scenario}.json`), JSON.stringify({ directory, patchPath, coverage: record.receipt.coverage }) + '\n');
});

for (const scenario of ['same-target', 'assume-unchanged', 'unmerged'] as const) test(`comparison entries retain exact evidence: ${scenario}`, async t => {
  const f = await fixture(t), client = await f.connect();
  const env = { PATH: '/usr/bin:/bin', HOME: f.base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (args: string[]) => execFileSync(git, args, { cwd: f.root, encoding: 'utf8', env });
  await mkdir(join(f.root, 'scope'));
  await writeFile(join(f.root, 'scope/file.txt'), 'before\n');
  await symlink('file.txt', join(f.root, 'scope/link'));
  run(['add', 'scope']); run(['commit', '-qm', 'link']);
  await writeFile(join(f.root, 'scope/file.txt'), 'after\n');
  const workspace = { roots: [{ name: 'r', absolutePath: join(f.root, 'scope') }], outputRoot: f.out };
  if (scenario === 'unmerged') {
    const blob = run(['rev-parse', 'HEAD:scope/file.txt']).trim();
    execFileSync(git, ['update-index', '--index-info'], { cwd: f.root, env, input: `100644 ${blob} 1\tscope/file.txt\n` });
  } else {
    if (scenario === 'assume-unchanged') run(['update-index', '--assume-unchanged', 'scope/link']);
    await unlink(join(f.root, 'scope/link'));
    await symlink(scenario === 'same-target' ? 'file.txt' : '../plan.md', join(f.root, 'scope/link'));
  }
  const result = await settle(client, await started(client, { workspace, purpose: 'review', task: 'Collect the change',
    outputName: `run-${scenario}`, patches: [{ id: 'p', root: 'r', comparison: { kind: 'worktree', base: 'HEAD', includeUntracked: true } }] }));
  if (scenario === 'same-target') {
    const ready = readyReply.Parse(result);
    const manifest = (await verifyBundle(ready.bundle.directory)).manifest;
    const patch = manifest.materials.find(material => material.kind === 'patch'); assert(patch?.kind === 'patch');
    assert.deepEqual(patch.receipt.coverage, ['file.txt']);
  } else assert.deepEqual(unsupportedEntryReply.Parse(result).source, { root: 'r', path: scenario === 'unmerged' ? 'file.txt' : 'link' });
});

test('occupied output names fail before discovery', async t => {
  const f = await fixture(t), client = await f.connect();
  const request = { workspace: f.workspace, purpose: 'investigation', task: 'Inspect the model' } satisfies Omit<CallerBuildRequest, 'outputName'>;
  await mkdir(join(f.out, 'taken-directory')); await writeFile(join(f.out, 'taken-file'), 'existing\n');
  await symlink(join(f.base, 'absent-target'), join(f.out, 'taken-link'));
  const before = (await readdir(f.out)).sort();
  for (const outputName of ['taken-directory', 'taken-file', 'taken-link']) {
    const failure = failedReply.Parse(await settle(client, await started(client, { ...request, outputName })));
    assert.equal(failure.code, 'alreadyExists', outputName);
  }
  assert.equal(f.provider.requests.length, 0);
  assert.deepEqual((await readdir(f.out)).sort(), before);
  assert.equal(await readlink(join(f.out, 'taken-link')), join(f.base, 'absent-target'));
  const completed = await started(client, { ...request, outputName: 'run-done' });
  readyReply.Parse(await settle(client, completed));
  const requests = f.provider.requests.length;
  const fresh = await f.connect();
  const repeated = failedReply.Parse(await settle(fresh, await started(fresh, { ...request, outputName: 'run-done' })));
  assert.equal(repeated.code, 'alreadyExists'); assert.notEqual(repeated.jobId, completed);
  assert.equal(f.provider.requests.length, requests);

  await rename(f.out, f.out + '-original'); await mkdir(f.out);
  const changed = failedReply.Parse(await settle(client, await started(client, { ...request, outputName: 'run-after-change' })));
  assert.equal(changed.code, 'rootChanged');
  const missing = await build(fresh, { ...request, workspace: { ...f.workspace, outputRoot: join(f.base, 'missing') },
    outputName: 'run-missing' });
  assert.equal(errorReply.Parse(toolJSON(missing)).code, 'notFound');
  assert.equal(f.provider.requests.length, requests);
});
