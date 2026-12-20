#!/usr/bin/env bash
# Shared guards for the BankJar launchd jobs (refresh-benchmarks.sh, refresh-apps.sh,
# verify-weekly.sh). Source it; it defines functions only. Bash 3.2 safe (macOS).
#
# Why it exists: a job that stops on "a worktree is left from an earlier run" stops
# forever, because nobody removes the worktree. The benchmark job sat in that state
# from 2026-12-01 to 2026-12-20, and the verifier sat behind an unreviewed PR from
# 2026-11-22. These functions decide, from facts, what is safe to clear, and name the
# cause when it is not.

if [ "$(type -t log)" != "function" ]; then
  log() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fi

# Untracked files a job writes into its own worktree. They never count as work.
JOB_GENERATED_RE='^\?\? (pr-body\.md|fetch\.log|verify\.log|pr-summary\.md|node_modules/?)$'

# job_trap_failures: call once after `set -E`. Remembers the last failing command so
# job_exit_note can name it.
job_trap_failures() {
  trap 'JOB_FAIL_CMD=$BASH_COMMAND; JOB_FAIL_LINE=$LINENO' ERR
}

# job_exit_note <exit status>: one line naming the failing command, for a non-zero exit.
job_exit_note() {
  local rc="$1"
  if [ "$rc" != "0" ]; then
    log "FAILED (exit ${rc}) at line ${JOB_FAIL_LINE:-?}: ${JOB_FAIL_CMD:-unknown command}"
  fi
}

# worktree_blockers <repo> <worktree> [own-run]
# Prints one line per reason the worktree must be kept; prints nothing when it is
# clean and everything it holds is on a remote branch. Fails closed: when the remote
# cannot be read it says so, because "is it on the remote?" is then unknown.
# With a third argument (own-run) uncommitted files are the finished run's own scratch
# (a dry run's report, a fetch that changed nothing worth shipping) and do not count;
# only commits no remote has do. At the start of a run they count: a leftover that
# someone edited is not a run's scratch.
worktree_blockers() {
  local repo="$1" wt="$2" own_run="${3:-}" head dirty
  if ! git -C "$wt" rev-parse --git-dir >/dev/null 2>&1; then
    echo "${wt} is not a git worktree"
    return 0
  fi
  dirty=""
  if [ -z "$own_run" ]; then
    dirty="$(git -C "$wt" status --porcelain 2>&1 | grep -vE "$JOB_GENERATED_RE" || true)"
  fi
  if [ -n "$dirty" ]; then
    echo "uncommitted work: $(printf '%s' "$dirty" | head -5 | tr '\n' ';')"
  fi
  if ! git -C "$repo" fetch -q --prune origin 2>/dev/null; then
    echo "git fetch origin failed, so it is unknown whether the commits reached the remote"
    return 0
  fi
  head="$(git -C "$wt" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$head" ] && [ -z "$(git -C "$repo" branch -r --contains "$head" 2>/dev/null | grep -E '^ *origin/' | grep -v ' -> ' || true)" ]; then
    echo "commit ${head} (branch $(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')) is on no remote branch"
  fi
}

# worktree_remove <repo> <worktree>: remove it and its local branch.
worktree_remove() {
  local repo="$1" wt="$2" branch
  branch="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  git -C "$repo" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
  git -C "$repo" worktree prune
  if [ -n "$branch" ] && [ "$branch" != "HEAD" ] && [ "$branch" != "main" ]; then
    git -C "$repo" branch -D "$branch" >/dev/null 2>&1 || true
  fi
}

# clear_leftover_worktree <repo> <worktree>
# Start-of-run guard. Returns 0 when the path is free (nothing there, or a leftover
# that was clean and fully on the remote, now removed). Returns 1, with the cause in
# the log, when the leftover holds work that exists nowhere else.
clear_leftover_worktree() {
  local repo="$1" wt="$2" causes
  [ -d "$wt" ] || return 0
  causes="$(worktree_blockers "$repo" "$wt")"
  if [ -z "$causes" ]; then
    log "removing ${wt}: left by an earlier run, clean, and every commit is on the remote"
    worktree_remove "$repo" "$wt"
    return 0
  fi
  log "STOP: ${wt} is left from an earlier run and holds work to keep:"
  printf '%s\n' "$causes" | while IFS= read -r line; do log "  - ${line}"; done
  log "Push or review it, then: git -C ${repo} worktree remove ${wt}"
  return 1
}

# finish_worktree <repo> <worktree>
# End-of-run cleanup (an EXIT trap calls it). Removes the worktree after the facts
# check; keeps it and names the cause when it holds work no remote has.
finish_worktree() {
  local repo="$1" wt="$2" causes
  [ -d "$wt" ] || return 0
  causes="$(worktree_blockers "$repo" "$wt" own-run)"
  if [ -z "$causes" ]; then
    worktree_remove "$repo" "$wt"
  else
    log "KEPT ${wt}: $(printf '%s' "$causes" | tr '\n' ' ')"
  fi
}

# push_branch <branch>: push from the current directory. A push that reports an
# error but left origin/<branch> at HEAD (a dropped connection after the remote
# accepted it) is a success; anything else names the cause and fails.
push_branch() {
  local branch="$1" mine theirs
  if git push -q -u origin "$branch"; then
    return 0
  fi
  git fetch -q origin "$branch" 2>/dev/null || true
  mine="$(git rev-parse HEAD)"
  theirs="$(git rev-parse --verify -q "origin/${branch}" || true)"
  if [ -n "$theirs" ] && [ "$mine" = "$theirs" ]; then
    log "git push of ${branch} reported an error, but origin/${branch} already holds ${mine}; going on"
    return 0
  fi
  log "FAILED: git push of ${branch} was rejected; local ${mine}, origin ${theirs:-none}"
  return 1
}

# open_pr <repo-slug> <branch> <title> <body-file>: print the URL of the open PR for
# the branch, creating it when there is none (a rerun must not fail on "already exists").
open_pr() {
  local slug="$1" branch="$2" title="$3" body="$4" url
  url="$(gh pr list --repo "$slug" --state open --head "$branch" --json url --jq '.[0].url // empty')" || return 1
  if [ -n "$url" ]; then
    printf '%s\n' "$url"
    return 0
  fi
  gh pr create --repo "$slug" --base main --head "$branch" --title "$title" --body-file "$body"
}

# supersede_prs <repo-slug> <reason, one line> <pr number>...
# Close each earlier verifier PR with a comment and delete its branch.
supersede_prs() {
  local slug="$1" reason="$2" n
  shift 2
  for n in "$@"; do
    if gh pr close "$n" --repo "$slug" --delete-branch --comment "$reason"; then
      log "closed #${n}: ${reason}"
    else
      log "could not close #${n}; close it by hand"
    fi
  done
}
