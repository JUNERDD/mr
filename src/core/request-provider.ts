import { type CnbRemote, parseCnbRemote } from './cnb-request.js'
import type { RequestProvider } from './request-command.js'
import { git, gitOutput } from '../git/client.js'
import { run } from '../runtime/runner.js'

export type ResolvedProviderPreset =
  | { kind: 'cnb-git'; provider: 'cnb' }
  | { kind: 'cnb-cli'; provider: 'cnb'; remote: CnbRemote | null }
  | { kind: 'cnb-oauth'; provider: 'cnb-oauth' }
  | { kind: 'github'; provider: 'github' }
  | { kind: 'gitlab'; provider: 'gitlab' }

/**
 * Resolves the configured provider to a command preset for the current `origin`.
 * `auto` detects the host and only picks a preset whose CLI is installed (`git cnb` or `cnb`, `gh`, `glab`);
 * `cnb` prefers `git cnb` and falls back to `@cnbcool/cnb-cli` (`cnb`); `cnb-oauth` applies to CNB origins and
 * falls back to `auto` detection elsewhere.
 */
export async function resolveProviderPreset(
  provider: RequestProvider,
  context: any,
): Promise<ResolvedProviderPreset | null> {
  if (provider === 'none') {
    return null
  }

  if (provider === 'cnb') {
    return resolveExplicitCnbPreset(context)
  }

  if (provider === 'cnb-oauth') {
    // Classify with the URL the OAuth command itself reads: `git remote get-url` applies `insteadOf` rewrites,
    // while the raw `remote.origin.url` would hide a CNB alias such as `cnb:group/repo.git`.
    const origin = await gitOutput(['remote', 'get-url', 'origin'], context)
    if (origin && isCnbRemote(origin)) {
      return { kind: 'cnb-oauth', provider: 'cnb-oauth' }
    }
  }

  // OAuth creation only exists for CNB, so cnb-oauth falls back to auto detection elsewhere; this keeps a global
  // cnb-oauth setting usable in GitHub/GitLab repositories.
  if (provider === 'auto' || provider === 'cnb-oauth') {
    return detectProviderPreset(await readOriginCandidates(context), context)
  }

  if (provider === 'github') {
    return { kind: 'github', provider: 'github' }
  }

  return { kind: 'gitlab', provider: 'gitlab' }
}

async function resolveExplicitCnbPreset(context: any): Promise<ResolvedProviderPreset> {
  if (await hasGitSubcommand('cnb', context)) {
    return { kind: 'cnb-git', provider: 'cnb' }
  }

  if (await hasExecutable('cnb', context)) {
    const origins = await readOriginCandidates(context)
    return { kind: 'cnb-cli', provider: 'cnb', remote: resolveCnbRemote(origins) }
  }

  return { kind: 'cnb-git', provider: 'cnb' }
}

async function detectProviderPreset(origins: string[], context: any): Promise<ResolvedProviderPreset | null> {
  for (const origin of origins) {
    if (isCnbRemote(origin)) {
      if (await hasGitSubcommand('cnb', context)) {
        return { kind: 'cnb-git', provider: 'cnb' }
      }

      if (await hasExecutable('cnb', context)) {
        return { kind: 'cnb-cli', provider: 'cnb', remote: parseCnbRemote(origin) }
      }

      return null
    }

    if (isGitHubRemote(origin)) {
      return (await hasExecutable('gh', context)) ? { kind: 'github', provider: 'github' } : null
    }

    if (isGitLabRemote(origin)) {
      return (await hasExecutable('glab', context)) ? { kind: 'gitlab', provider: 'gitlab' } : null
    }
  }

  return null
}

async function hasGitSubcommand(command: string, context: any) {
  const result = await git([command, '-h'], context, { quiet: true, allowFailure: true })
  if (result.exitCode === 0) {
    return true
  }

  const output = result.all ?? ''
  return Boolean(output && !/not a git command|不是 git 命令|No manual entry/u.test(output))
}

async function readOriginCandidates(context: any): Promise<string[]> {
  const rewritten = await gitOutput(['remote', 'get-url', 'origin'], context)
  const raw = await gitOutput(['config', '--get', 'remote.origin.url'], context)
  return [rewritten, raw].filter(
    (value, index, list): value is string => Boolean(value) && list.indexOf(value) === index,
  )
}

function resolveCnbRemote(origins: string[]): CnbRemote | null {
  for (const origin of origins) {
    const remote = parseCnbRemote(origin)
    if (remote) {
      return remote
    }
  }

  return null
}

async function hasExecutable(command: string, context: any) {
  const result = await run('sh', ['-c', `command -v ${command}`], {
    allowFailure: true,
    context,
    quiet: true,
  })
  return result.exitCode === 0
}

function isCnbRemote(origin: string) {
  const parsed = parseCnbRemote(origin)
  if (parsed) {
    return parsed.host === 'cnb.cool' || parsed.host.endsWith('.cnb.cool')
  }

  return /(^|[/:@.])cnb\.cool([/:.]|$)/iu.test(origin)
}

function isGitHubRemote(origin: string) {
  return /(^|[/:@.])github\.com([/:.]|$)/iu.test(origin)
}

function isGitLabRemote(origin: string) {
  return /(^|[/:@.])gitlab\.com([/:.]|$)/iu.test(origin)
}
