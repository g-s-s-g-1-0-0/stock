#!/usr/bin/env bash
# Publish staged data without moving main.
#
# Vercel clones every main push before it can skip a data-only build. A cache
# commit is large enough that GitHub answers 403, and Vercel then emails a
# failed production deploy. The site reads these JSON files from the live-data
# branch, which does not create a deployment.
set -euo pipefail

BRANCH="live-data"
MESSAGE="${1:-}"

# A failed overlay must never turn the old main snapshot into live data.
fetch_live_data() {
  local attempt
  for attempt in 1 2 3; do
    if git fetch --no-tags --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then sleep $((attempt * 5)); fi
  done
  echo "::error::Cannot load $BRANCH. Refusing to publish from main." >&2
  return 1
}

overlay_published_data() {
  fetch_live_data
  git checkout "origin/$BRANCH" -- data web/public/api
  git rev-parse "origin/$BRANCH" > "$(git rev-parse --git-path live-data-base)"
}

publish_index() {
  if [ -z "$MESSAGE" ]; then
    echo "Commit message required." >&2
    exit 1
  fi
  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  local base parent tree commit attempt
  base="$(cat "$(git rev-parse --git-path live-data-base)")"
  local search=(data/search_universe.json data/cache/stock-search.json web/public/api/stock-search.json)
  for attempt in 1 2 3; do
    fetch_live_data
    parent="$(git rev-parse "origin/$BRANCH")"
    # A concurrent research job may still have the pre-refresh search index.
    if ! git diff --quiet "$base" "$parent" -- data/search_universe.json; then
      if ! git diff --cached --quiet "$base" -- data/search_universe.json; then
        echo "::error::Concurrent universe update. Refusing to overwrite newer listings." >&2
        exit 1
      fi
      git restore --source="$parent" --staged --worktree -- "${search[@]}"
    fi
    # Do not roll back the weekly allocation inputs during concurrent publications.
    local trends=(data/cache/market-trends.json web/public/api/market-trends.json)
    if ! git diff --quiet "$base" "$parent" -- "${trends[@]}"; then
      if ! git diff --cached --quiet "$base" -- "${trends[@]}"; then
        echo "::error::Concurrent market trend update. Refusing to overwrite weekly rankings." >&2
        exit 1
      fi
      git restore --source="$parent" --staged --worktree -- "${trends[@]}"
    fi
    tree="$(git write-tree)"
    if [ "$tree" = "$(git rev-parse "$parent^{tree}")" ]; then
      echo "No live-data changes."
      exit 0
    fi
    commit="$(git commit-tree "$tree" -p "$parent" -m "$MESSAGE")"
    if git push origin "$commit:refs/heads/$BRANCH"; then
      echo "$commit" > "$(git rev-parse --git-path live-data-base)"
      echo "Published $commit to $BRANCH."
      exit 0
    fi
    echo "Push rejected; retrying on the latest $BRANCH (attempt $attempt/3)."
    sleep $((attempt * 5))
  done
  echo "Failed to publish to $BRANCH." >&2
  exit 1
}

case "${1:-}" in
  --overlay)
    overlay_published_data
    ;;
  "")
    echo "Usage: publish_live_data.sh --overlay | publish_live_data.sh \"commit message\"" >&2
    exit 1
    ;;
  *)
    publish_index
    ;;
esac
