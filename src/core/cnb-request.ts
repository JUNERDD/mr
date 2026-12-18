export type CnbRemote = {
  host: string
  repo: string
}

const SAFE_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/u

const CNB_PULL_URL_NODE_SCRIPT =
  'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));const n=r.data&&r.data.number;if(!(r.status>=200&&r.status<300&&/^[1-9][0-9]*$/.test(String(n))))process.exit(1);console.log("https://"+process.argv[1].toLowerCase()+"/"+process.argv[2]+"/-/pulls/"+n)'

// Creates the CNB request through the `cnb` CLI's saved OAuth login (`cnb login --host cnb.cool`), so it needs no
// shell wrapper or exported token. Inherited CNB_* variables are removed for the child because the CLI prefers them
// over its saved login. Once the POST succeeded, a response that cannot be parsed is only echoed, never turned into
// a failure, so a retry cannot create a duplicate request. Non-CNB origins never reach this command because the
// provider falls back to auto detection; the origin check still rejects CNB origins that are not HTTPS URLs.
export const CNB_OAUTH_COMMAND = [
  'origin=$(git remote get-url origin) || exit 1',
  'case "$origin" in',
  '  https://cnb.cool/*) repo=${origin#https://cnb.cool/}; repo=${repo%/}; repo=${repo%.git} ;;',
  '  *) echo "cnb-oauth 只支持 https://cnb.cool/ 开头的 origin，当前: $origin" >&2; exit 1 ;;',
  'esac',
  'response=$(env -u CNB_TOKEN -u CNB_TOKEN_FOR_CODEBUDDY -u CNB_API_ENDPOINT cnb pulls post-pull --verbose --repo "$repo" --head "$MR_SOURCE_BRANCH" --base "$MR_TARGET_BRANCH" --title "$MR_SOURCE_BRANCH -> $MR_TARGET_BRANCH") || { printf \'%s\\n\' "$response" >&2; exit 1; }',
  `printf '%s\\n' "$response" | node -e '${CNB_PULL_URL_NODE_SCRIPT}' cnb.cool "$repo" || printf '%s\\n' "$response" >&2`,
].join('\n')

const CNB_CLI_RUNTIME_ORIGIN_LINES = [
  "origin=$(git remote get-url origin 2>/dev/null) || origin=''",
  'case "$origin" in',
  '  http://*/*|https://*/*|ssh://*/*) ;;',
  "  *://*|'') origin=$(git config --get remote.origin.url) || exit 1 ;;",
  'esac',
  'case "$origin" in',
  '  http://*/*|https://*/*|ssh://*/*) rest=${origin#*://}; auth=${rest%%/*}; repo=${rest#*/}; host=${auth##*@}; host=${host%%:*} ;;',
  "  *://*) host=''; repo='' ;;",
  "  *:*/*) auth=${origin%%:*}; case \"$auth\" in */*) host=''; repo='' ;; *@*|*.*) host=${auth##*@}; repo=${origin#*:} ;; *) host=''; repo='' ;; esac ;;",
  "  *) host=''; repo='' ;;",
  'esac',
  'repo=${repo%%[?#]*}',
  'while [ "${repo#/}" != "$repo" ]; do repo=${repo#/}; done',
  'while [ "${repo%/}" != "$repo" ]; do repo=${repo%/}; done',
  'case "$repo" in */.[Gg][Ii][Tt]|.[Gg][Ii][Tt]) repo=\'\' ;; *.[Gg][Ii][Tt]) repo=${repo%.[Gg][Ii][Tt]} ;; esac',
  'while [ "${repo%/}" != "$repo" ]; do repo=${repo%/}; done',
  'case "$host:$repo" in',
  '  :*|*[[:space:]]*:*|*:*[[:space:]]*|*:*//*|*:|*:/*|*:/|*:.|*:..|*:./*|*:../*|*:*/.|*:*/..|*:*/./*|*:*/../*) echo "无法从 origin 解析 CNB 仓库路径: $origin" >&2; exit 1 ;;',
  '  *:*/*) ;;',
  '  *) echo "无法从 origin 解析 CNB 仓库路径: $origin" >&2; exit 1 ;;',
  'esac',
]

/**
 * Extracts the host and repository slug (including nested CNB groups like `org/sub/repo`) from an HTTPS, HTTP,
 * `ssh://`, or SCP-style Git remote URL. Rejects traversal segments and shell-unsafe characters.
 */
export function parseCnbRemote(origin: string): CnbRemote | null {
  const trimmed = origin.trim()
  if (!trimmed) {
    return null
  }

  let host: string
  let rawPath: string

  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    const rawAfterAuthority = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu, '').split(/[?#]/u)[0] ?? ''
    if (/(^|\/)\.\.?(\/|$)/u.test(rawAfterAuthority)) {
      return null
    }

    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      return null
    }
    if (!/^(?:https?|ssh):$/iu.test(url.protocol)) {
      return null
    }
    host = url.hostname.toLowerCase()
    rawPath = url.pathname
  } else {
    const match = /^(?:([^/@:\s]+)@)?([^/@:\s]+):([^\s?#]+)$/u.exec(trimmed)
    if (!match) {
      return null
    }
    const user = match[1]
    host = match[2].toLowerCase()
    if (!user && !host.includes('.')) {
      return null
    }
    rawPath = match[3]
  }

  return normalizeCnbRemote(host, rawPath)
}

/**
 * Builds the `@cnbcool/cnb-cli` (`cnb pulls post-pull`) preset command. When a validated CNB remote is known,
 * passes `--repo` directly for clean `--config --show` / `--dry-run` output; otherwise parses `origin` at runtime.
 */
export function buildCnbCliCommand(remote?: CnbRemote | null): string {
  const safeRemote = remote ? normalizeCnbRemote(remote.host.toLowerCase(), remote.repo) : null
  if (safeRemote) {
    return [
      `response=$(cnb pulls post-pull --verbose --repo ${safeRemote.repo} --head "$MR_SOURCE_BRANCH" --base "$MR_TARGET_BRANCH" --title "$MR_SOURCE_BRANCH -> $MR_TARGET_BRANCH") || { [ -n "$response" ] && printf '%s\\n' "$response" >&2; exit 1; }`,
      `printf '%s\\n' "$response" | node -e '${CNB_PULL_URL_NODE_SCRIPT}' ${safeRemote.host} ${safeRemote.repo} || { [ -n "$response" ] && printf '%s\\n' "$response" >&2; true; }`,
    ].join('\n')
  }

  return [
    ...CNB_CLI_RUNTIME_ORIGIN_LINES,
    'response=$(cnb pulls post-pull --verbose --repo "$repo" --head "$MR_SOURCE_BRANCH" --base "$MR_TARGET_BRANCH" --title "$MR_SOURCE_BRANCH -> $MR_TARGET_BRANCH") || { [ -n "$response" ] && printf \'%s\\n\' "$response" >&2; exit 1; }',
    `printf '%s\\n' "$response" | node -e '${CNB_PULL_URL_NODE_SCRIPT}' "$host" "$repo" || { [ -n "$response" ] && printf '%s\\n' "$response" >&2; true; }`,
  ].join('\n')
}

function normalizeCnbRemote(host: string, rawPath: string): CnbRemote | null {
  if (!SAFE_HOST_PATTERN.test(host) || /(^|\/)\.\.?(\/|$)/u.test(rawPath)) {
    return null
  }

  const normalized = rawPath.replace(/^\/+/u, '').replace(/\/+$/u, '')
  if (!normalized || /(^|\/)\.git$/iu.test(normalized)) {
    return null
  }

  const repo = normalized.replace(/\.git$/iu, '').replace(/\/+$/u, '')
  const segments = repo.split('/')
  if (segments.length < 2) {
    return null
  }

  if (!segments.every((segment) => SAFE_SEGMENT_PATTERN.test(segment) && segment !== '.' && segment !== '..')) {
    return null
  }

  return { host, repo }
}
