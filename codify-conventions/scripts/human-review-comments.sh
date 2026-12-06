#!/usr/bin/env bash
# Review comments from humans that led to a change, on the last N open or merged PRs.
#   human-review-comments.sh <owner/repo> [limit=50, max 100]
# Prints one JSON object per thread: { pr, path, line, author, body, url }.
# Kept: the first comment of a thread, written by a User (not a Bot; the PR author counts),
# on a thread that was resolved or outdated (a later commit changed the commented line).
set -euo pipefail
repo=$1 limit=${2:-50}
gh api graphql -F owner="${repo%/*}" -F name="${repo#*/}" -F limit="$limit" -f query='
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN, MERGED], last: $limit) {
      nodes {
        number
        reviewThreads(first: 100) {
          nodes {
            isResolved isOutdated path line originalLine
            comments(first: 1) { nodes { body url author { __typename login } } }
          }
        }
      }
    }
  }
}' --jq '
  .data.repository.pullRequests.nodes[] as $pr
  | $pr.reviewThreads.nodes[]
  | select(.isResolved or .isOutdated)
  | .comments.nodes[0] as $c
  | select($c.author.__typename == "User")
  | { pr: $pr.number, path, line: (.line // .originalLine), author: $c.author.login, body: $c.body, url: $c.url }'
