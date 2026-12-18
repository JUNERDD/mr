import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vitest'
import { buildCnbCliCommand, parseCnbRemote } from '../src/core/cnb-request.js'
import { createContext } from '../src/core/context.js'
import { printDryRun } from '../src/core/dry-run.js'
import { readRequestCommandSettings, writeRequestProviderConfig } from '../src/core/request-command.js'
import { readDetachedSettings, readMrSettings } from '../src/core/settings.js'
import { createUi } from '../src/ui/terminal.js'
import { printSettings } from '../src/workflow/config-output.js'
import { createMrFromTargetBranch } from '../src/workflow/create-mr.js'
import { readWorktreeDirSettings } from '../src/workflow/worktree-dir.js'

const execFileAsync = promisify(execFile)

async function buildIsolatedPath(bin: string) {
  const dirs = new Set<string>([bin, dirname(process.execPath), '/usr/bin', '/bin'])
  try {
    const gitPath = (await execFileAsync('which', ['git'])).stdout.trim()
    if (gitPath) {
      dirs.add(dirname(gitPath))
    }
  } catch {
    // `/usr/bin` fallback covers standard macOS/Linux Git installations.
  }

  return [...dirs].join(':')
}

async function writeFakeCnb(bin: string) {
  await writeFile(
    join(bin, 'cnb'),
    [
      '#!/bin/sh',
      'if [ -n "$FAKE_CNB_ARGS" ]; then',
      '  printf \'%s\\n\' "$@" > "$FAKE_CNB_ARGS"',
      'fi',
      'if [ -n "$FAKE_CNB_ENV" ]; then',
      '  printf \'%s|%s\\n\' "${CNB_TOKEN-unset}" "${CNB_API_ENDPOINT-unset}" > "$FAKE_CNB_ENV"',
      'fi',
      'if [ "$FAKE_CNB_MODE" = http-fail ]; then echo \'{"status":422,"data":{"errmsg":"already exists"}}\'; exit 3; fi',
      'if [ "$FAKE_CNB_MODE" = stderr-fail ]; then echo "auth failed" >&2; exit 1; fi',
      'if [ "$FAKE_CNB_MODE" = weird ]; then echo "not json"; exit 0; fi',
      'echo \'{"status":201,"data":{"number":"4779"}}\'',
      '',
    ].join('\n'),
  )
  await chmod(join(bin, 'cnb'), 0o755)
}

async function writeFakeGitCnb(bin: string) {
  await writeFile(join(bin, 'git-cnb'), ['#!/bin/sh', 'if [ "$1" = "-h" ]; then exit 0; fi', 'exit 1', ''].join('\n'))
  await chmod(join(bin, 'git-cnb'), 0o755)
}

async function writeFakeGh(bin: string) {
  await writeFile(join(bin, 'gh'), ['#!/bin/sh', 'if [ "$1" = "--version" ]; then exit 0; fi', 'exit 1', ''].join('\n'))
  await chmod(join(bin, 'gh'), 0o755)
}

function captureUi() {
  let output = ''
  const ui = createUi({
    color: false,
    spinner: false,
    stream: {
      isTTY: false,
      write(chunk: string) {
        output += chunk
        return true
      },
    } as any,
    env: {},
  })

  return { ui, read: () => output }
}

test('parseCnbRemote extracts host and multi-segment repo slugs from HTTPS and SSH URLs', () => {
  assert.deepEqual(parseCnbRemote('https://cnb.cool/hixcode/hix/ai-collection'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('https://cnb.cool/hixcode/hix/ai-collection.git'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('https://cnb.cool/hixcode/hix/ai-collection.GIT/'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('https://user:token@cnb.cool:443/a/b/c/d.git'), {
    host: 'cnb.cool',
    repo: 'a/b/c/d',
  })
  assert.deepEqual(parseCnbRemote('git@cnb.cool:hixcode/hix/ai-collection.git'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('git@cnb.cool:/hixcode/hix/ai-collection.git'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('ssh://git@cnb.cool/hixcode/hix/ai-collection.git'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('ssh://git@cnb.cool:22/hixcode/hix/ai-collection.git'), {
    host: 'cnb.cool',
    repo: 'hixcode/hix/ai-collection',
  })
  assert.deepEqual(parseCnbRemote('https://CNB.COOL/my.org/my.repo.js.git'), {
    host: 'cnb.cool',
    repo: 'my.org/my.repo.js',
  })
})

test('parseCnbRemote rejects non-remote URLs, traversal segments, and shell-unsafe paths', () => {
  assert.equal(parseCnbRemote('file:///tmp/origin.git'), null)
  assert.equal(parseCnbRemote('cnb:hixcode/hix/ai-collection.git'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/onlyone'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/org/.git'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/.git'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a/../b/c'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a/./b'), null)
  assert.equal(parseCnbRemote('git@cnb.cool:a/../b.git'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a//b'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a/b$(id)'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a/b;id'), null)
  assert.equal(parseCnbRemote('https://cnb.cool/a/b c'), null)
})

test('auto and cnb providers detect @cnbcool/cnb-cli alongside git-cnb with clean precedence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mr-cnb-cli-detect-'))
  const repo = join(root, 'repo')
  const binCnbOnly = join(root, 'bin-cnb-only')
  const binBoth = join(root, 'bin-both')
  const binEmpty = join(root, 'bin-empty')
  const globalConfig = join(root, 'global.gitconfig')
  const originalCwd = process.cwd()
  const originalPath = process.env.PATH
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL

  try {
    await mkdir(binCnbOnly)
    await mkdir(binBoth)
    await mkdir(binEmpty)
    await writeFakeCnb(binCnbOnly)
    await writeFakeGh(binCnbOnly)
    await writeFakeCnb(binBoth)
    await writeFakeGitCnb(binBoth)
    await execFileAsync('git', ['init', repo])
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.chdir(repo)

    const context = { env: {}, ui: createUi({ quiet: true }) }

    // Only `cnb` installed: auto detects HTTPS, SCP SSH, ssh://, and insteadOf CNB remotes with nested groups.
    process.env.PATH = await buildIsolatedPath(binCnbOnly)
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://cnb.cool/hixcode/hix/ai-collection'])
    const httpsAuto = await readRequestCommandSettings(context)
    assert.equal(httpsAuto.provider, 'cnb')
    assert.equal(httpsAuto.source, 'auto')
    assert.match(httpsAuto.effective ?? '', /cnb pulls post-pull --verbose --repo hixcode\/hix\/ai-collection/u)

    await execFileAsync('git', ['remote', 'set-url', 'origin', 'git@cnb.cool:hixcode/hix/ai-collection.git'])
    const scpAuto = await readRequestCommandSettings(context)
    assert.equal(scpAuto.provider, 'cnb')
    assert.match(scpAuto.effective ?? '', /--repo hixcode\/hix\/ai-collection/u)

    await execFileAsync('git', ['remote', 'set-url', 'origin', 'ssh://git@cnb.cool:22/hixcode/hix/ai-collection.git'])
    const sshAuto = await readRequestCommandSettings(context)
    assert.equal(sshAuto.provider, 'cnb')
    assert.match(sshAuto.effective ?? '', /--repo hixcode\/hix\/ai-collection/u)

    await execFileAsync('git', ['config', 'url.https://cnb.cool/.insteadOf', 'cnb:'])
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'cnb:hixcode/hix/ai-collection.git'])
    const aliasAuto = await readRequestCommandSettings(context)
    assert.equal(aliasAuto.provider, 'cnb')
    assert.match(aliasAuto.effective ?? '', /--repo hixcode\/hix\/ai-collection/u)
    await execFileAsync('git', ['config', '--unset', 'url.https://cnb.cool/.insteadOf'])

    // A GitHub repository whose name contains `cnb.cool` must resolve as GitHub, not CNB.
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'https://github.com/example/cnb.cool.git'])
    const githubNamedCnb = await readRequestCommandSettings(context)
    assert.equal(githubNamedCnb.effective, 'gh pr create --fill --head "$MR_SOURCE_BRANCH" --base "$MR_TARGET_BRANCH"')
    assert.equal(githubNamedCnb.provider, 'github')

    // An unknown host whose repo name contains `cnb.cool` must not match CNB either.
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'https://example.com/example/cnb.cool.git'])
    const unknownNamedCnb = await readRequestCommandSettings(context)
    assert.equal(unknownNamedCnb.effective, null)
    assert.equal(unknownNamedCnb.provider, 'auto')

    // Explicit `cnb` provider works on self-hosted CNB origins and outside Git repositories.
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'https://cnb.example.com/group/sub/repo.git'])
    await writeRequestProviderConfig('cnb', 'local', context)
    const selfHostedCnb = await readRequestCommandSettings(context)
    assert.equal(selfHostedCnb.provider, 'cnb')
    assert.equal(selfHostedCnb.source, 'auto')
    assert.match(selfHostedCnb.effective ?? '', /--repo group\/sub\/repo/u)

    process.chdir(root)
    const outsideRepoCnb = await readRequestCommandSettings({
      ...context,
      env: { MR_REQUEST_PROVIDER: 'cnb' },
    })
    assert.equal(outsideRepoCnb.provider, 'cnb')
    assert.match(outsideRepoCnb.effective ?? '', /cnb pulls post-pull --verbose --repo "\$repo"/u)
    process.chdir(repo)

    // Both `git cnb` and `cnb` installed: git cnb keeps precedence for backward compatibility.
    process.env.PATH = await buildIsolatedPath(binBoth)
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'https://cnb.cool/hixcode/hix/ai-collection'])
    const explicitBoth = await readRequestCommandSettings(context)
    assert.equal(explicitBoth.effective, 'git cnb pull create -H "$MR_SOURCE_BRANCH" -B "$MR_TARGET_BRANCH"')

    const autoBoth = await readRequestCommandSettings({ ...context, env: { MR_REQUEST_PROVIDER: 'auto' } })
    assert.equal(autoBoth.effective, 'git cnb pull create -H "$MR_SOURCE_BRANCH" -B "$MR_TARGET_BRANCH"')
    assert.equal(autoBoth.provider, 'cnb')

    // Neither installed: `auto` returns null; explicit `cnb` keeps the default preset.
    process.env.PATH = await buildIsolatedPath(binEmpty)
    const autoNone = await readRequestCommandSettings({ ...context, env: { MR_REQUEST_PROVIDER: 'auto' } })
    assert.equal(autoNone.effective, null)
    assert.equal(autoNone.provider, 'auto')
    assert.equal(autoNone.source, 'builtin')

    const explicitNone = await readRequestCommandSettings(context)
    assert.equal(explicitNone.effective, 'git cnb pull create -H "$MR_SOURCE_BRANCH" -B "$MR_TARGET_BRANCH"')
  } finally {
    process.chdir(originalCwd)
    if (originalPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = originalPath
    }
    if (originalGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL
    } else {
      process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('cnb CLI preset command executes safely with shell-special branch names and preserves native cnb auth', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mr-cnb-cli-exec-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const originalCwd = process.cwd()
  const originalPath = process.env.PATH

  try {
    await mkdir(bin)
    await writeFakeCnb(bin)
    await execFileAsync('git', ['init', repo])
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://cnb.cool/hixcode/hix/ai-collection'], { cwd: repo })
    process.chdir(repo)
    process.env.PATH = await buildIsolatedPath(bin)

    const context = { env: {}, ui: createUi({ quiet: true }) }
    const command = (await readRequestCommandSettings(context)).effective
    assert.ok(command)

    const argsFile = join(root, 'args.txt')
    const envFile = join(root, 'env.txt')
    const sentinel = join(root, 'pwned')

    const runCmd = (
      cmd: string,
      {
        mode = 'ok',
        sourceBranch = 'mr/test/feat/demo',
        targetBranch = 'test',
        extraEnv = {},
      }: {
        extraEnv?: Record<string, string>
        mode?: string
        sourceBranch?: string
        targetBranch?: string
      } = {},
    ) =>
      execFileAsync('sh', ['-c', cmd], {
        cwd: repo,
        env: {
          ...process.env,
          FAKE_CNB_ARGS: argsFile,
          FAKE_CNB_ENV: envFile,
          FAKE_CNB_MODE: mode,
          MR_SOURCE_BRANCH: sourceBranch,
          MR_TARGET_BRANCH: targetBranch,
          ...extraEnv,
        },
      })

    const ok = await runCmd(command, {
      extraEnv: { CNB_API_ENDPOINT: 'https://api.cnb.cool', CNB_TOKEN: 'my-token' },
    })
    assert.equal(ok.stdout.trim(), 'https://cnb.cool/hixcode/hix/ai-collection/-/pulls/4779')
    assert.deepEqual((await readFile(argsFile, 'utf8')).trim().split('\n'), [
      'pulls',
      'post-pull',
      '--verbose',
      '--repo',
      'hixcode/hix/ai-collection',
      '--head',
      'mr/test/feat/demo',
      '--base',
      'test',
      '--title',
      'mr/test/feat/demo -> test',
    ])
    assert.equal((await readFile(envFile, 'utf8')).trim(), 'my-token|https://api.cnb.cool')

    // Adversarial shell characters in branch names must never be executed or word-split.
    const trickySource = `feat/$(touch ${sentinel}) \`touch ${sentinel}\` "q" 's';echo x`
    const trickyTarget = `release/v1 $HOME`
    const safeRun = await runCmd(command, { sourceBranch: trickySource, targetBranch: trickyTarget })
    assert.equal(safeRun.stdout.trim(), 'https://cnb.cool/hixcode/hix/ai-collection/-/pulls/4779')
    await assert.rejects(access(sentinel))
    assert.deepEqual((await readFile(argsFile, 'utf8')).trim().split('\n'), [
      'pulls',
      'post-pull',
      '--verbose',
      '--repo',
      'hixcode/hix/ai-collection',
      '--head',
      trickySource,
      '--base',
      trickyTarget,
      '--title',
      `${trickySource} -> ${trickyTarget}`,
    ])

    await assert.rejects(runCmd(command, { mode: 'http-fail' }), (error: any) => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /"status":422/u)
      return true
    })

    await assert.rejects(runCmd(command, { mode: 'stderr-fail' }), (error: any) => {
      assert.equal(error.code, 1)
      assert.equal(error.stdout, '')
      assert.match(error.stderr, /auth failed/u)
      return true
    })

    const weird = await runCmd(command, { mode: 'weird' })
    assert.equal(weird.stdout.trim(), '')
    assert.match(weird.stderr, /not json/u)

    // Runtime-parsing fallback command handles SSH, nested groups, and rejects invalid remotes.
    const runtimeCommand = buildCnbCliCommand(null)
    await execFileAsync('git', ['remote', 'set-url', 'origin', 'git@cnb.cool:hixcode/hix/ai-collection.git'], {
      cwd: repo,
    })
    const runtimeScp = await runCmd(runtimeCommand)
    assert.equal(runtimeScp.stdout.trim(), 'https://cnb.cool/hixcode/hix/ai-collection/-/pulls/4779')

    await execFileAsync('git', ['remote', 'set-url', 'origin', 'ssh://git@cnb.cool:22/hixcode/hix/ai-collection.git'], {
      cwd: repo,
    })
    const runtimeSsh = await runCmd(runtimeCommand)
    assert.equal(runtimeSsh.stdout.trim(), 'https://cnb.cool/hixcode/hix/ai-collection/-/pulls/4779')

    for (const invalidOrigin of [
      'file:///tmp/local.git',
      'https://cnb.cool/onlyone',
      'https://cnb.cool/a/..',
      'https://cnb.cool/a/../b',
      'https://cnb.cool/org/.git',
    ]) {
      await execFileAsync('git', ['remote', 'set-url', 'origin', invalidOrigin], { cwd: repo })
      await assert.rejects(runCmd(runtimeCommand), (error: any) => {
        assert.equal(error.code, 1)
        assert.match(error.stderr, /无法从 origin 解析 CNB 仓库路径/u)
        return true
      })
    }
  } finally {
    process.chdir(originalCwd)
    if (originalPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = originalPath
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('config --show and --dry-run render the resolved cnb CLI preset clearly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mr-cnb-cli-display-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const globalConfig = join(root, 'global.gitconfig')
  const originalCwd = process.cwd()
  const originalPath = process.env.PATH
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL

  try {
    await mkdir(bin)
    await writeFakeCnb(bin)
    await execFileAsync('git', ['init', repo])
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://cnb.cool/hixcode/hix/ai-collection'], { cwd: repo })
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    process.chdir(repo)
    process.env.PATH = await buildIsolatedPath(bin)

    const configOutput = captureUi()
    const configContext = createContext({ env: {}, ui: configOutput.ui })
    printSettings(
      await readMrSettings(configContext),
      await readDetachedSettings(configContext),
      await readRequestCommandSettings(configContext),
      await readWorktreeDirSettings(configContext),
      configContext,
    )
    const renderedConfig = configOutput.read()
    assert.match(renderedConfig, /请求 provider: cnb \(内置默认\)/u)
    assert.match(renderedConfig, /合并请求命令: \(provider 预设\)/u)
    assert.match(renderedConfig, /cnb pulls post-pull --verbose --repo hixcode\/hix\/ai-collection/u)

    const dryRunOutput = captureUi()
    const dryRunContext = createContext({ detached: true, dryRun: true, env: {}, ui: dryRunOutput.ui })
    await printDryRun('test', 'feat/demo', dryRunContext, 'merge', { detached: true })
    const renderedDryRun = dryRunOutput.read()
    assert.match(renderedDryRun, /运行合并请求命令 mr\/test\/feat\/demo -> test/u)
    assert.match(renderedDryRun, /cnb pulls post-pull --verbose --repo hixcode\/hix\/ai-collection/u)
    assert.doesNotMatch(renderedDryRun, /未配置 mr\.requestCommand/u)
  } finally {
    process.chdir(originalCwd)
    if (originalPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = originalPath
    }
    if (originalGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL
    } else {
      process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('auto-detected CNB repositories fall back to @cnbcool/cnb-cli when git-cnb is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mr-merge-cnb-cli-auto-'))
  const originalCwd = process.cwd()
  const originalPath = process.env.PATH
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL

  try {
    const remote = join(root, 'origin.git')
    const repo = join(root, 'repo')
    const bin = join(root, 'bin')
    const argsFile = join(root, 'cnb-args.txt')
    const globalConfig = join(root, 'global.gitconfig')
    await mkdir(repo)
    await mkdir(bin)
    await writeFakeCnb(bin)

    process.env.GIT_CONFIG_GLOBAL = globalConfig
    await execFileAsync('git', ['init', '--bare', remote], { cwd: root })
    await execFileAsync('git', ['init'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    await execFileAsync(
      'git',
      ['config', `url.${pathToFileURL(remote).href}.insteadOf`, 'https://cnb.cool/hixcode/hix/ai-collection'],
      { cwd: repo },
    )
    await writeFile(join(repo, 'README.md'), 'base\n')
    await execFileAsync('git', ['add', 'README.md'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo })
    await execFileAsync('git', ['branch', '-M', 'main'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://cnb.cool/hixcode/hix/ai-collection'], { cwd: repo })
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: repo })

    await execFileAsync('git', ['switch', '-c', 'test'], { cwd: repo })
    await writeFile(join(repo, 'target.txt'), 'target\n')
    await execFileAsync('git', ['add', 'target.txt'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'target'], { cwd: repo })
    await execFileAsync('git', ['push', '-u', 'origin', 'test'], { cwd: repo })

    await execFileAsync('git', ['switch', 'main'], { cwd: repo })
    await execFileAsync('git', ['switch', '-c', 'feature/demo'], { cwd: repo })
    await writeFile(join(repo, 'feature.txt'), 'feature\n')
    await execFileAsync('git', ['add', 'feature.txt'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'feature'], { cwd: repo })

    process.chdir(repo)
    process.env.PATH = await buildIsolatedPath(bin)

    const output = captureUi()
    const context = createContext({
      detached: true,
      env: { FAKE_CNB_ARGS: argsFile },
      ui: output.ui,
    })

    await createMrFromTargetBranch('test', context)

    assert.deepEqual((await readFile(argsFile, 'utf8')).trim().split('\n'), [
      'pulls',
      'post-pull',
      '--verbose',
      '--repo',
      'hixcode/hix/ai-collection',
      '--head',
      'mr/test/feature/demo',
      '--base',
      'test',
      '--title',
      'mr/test/feature/demo -> test',
    ])
    assert.match(output.read(), /https:\/\/cnb\.cool\/hixcode\/hix\/ai-collection\/-\/pulls\/4779/u)
  } finally {
    process.chdir(originalCwd)
    if (originalPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = originalPath
    }
    if (originalGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL
    } else {
      process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig
    }
    await rm(root, { recursive: true, force: true })
  }
})
