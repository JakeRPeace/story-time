#!/usr/bin/env bash
# Helper to deploy the Reader App Clip link host, Edge Functions, and switchover flag
# in the safe rollout order documented in docs/plan/reader-app-clip.md.
#
# Usage:
#   bash scripts/deploy-reader-clip-backend.sh links
#   bash scripts/deploy-reader-clip-backend.sh functions
#   bash scripts/deploy-reader-clip-backend.sh enable-invite-route
#   bash scripts/deploy-reader-clip-backend.sh rollback-invite-route
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

CMD="${1:-}"
case "$CMD" in
  links)
    echo "==> Deploying web/links (static assets + Pages Functions) to Cloudflare Pages..."
    (cd web/links && wrangler pages deploy . --project-name family-story-links --branch main)
    echo "==> Verifying live https://story.peaces.lol endpoints..."
    node scripts/verify-invite-live-links.mjs https://story.peaces.lol
    ;;
  functions)
    echo "==> Deploying reader-invitations and reader-invitation-preview Supabase Edge Functions..."
    supabase functions deploy reader-invitations
    supabase functions deploy reader-invitation-preview --no-verify-jwt
    ;;
  enable-invite-route)
    echo "==> Switching READER_INVITATION_REDIRECT_URL to https://story.peaces.lol/invite..."
    supabase secrets set READER_INVITATION_REDIRECT_URL=https://story.peaces.lol/invite
    echo "Done. New invitations now issue /invite#token=… links."
    ;;
  rollback-invite-route)
    echo "==> Rolling back READER_INVITATION_REDIRECT_URL to https://story.peaces.lol/auth/callback..."
    supabase secrets set READER_INVITATION_REDIRECT_URL=https://story.peaces.lol/auth/callback
    echo "Done. New invitations now issue /auth/callback#token=… links while both routes remain active."
    ;;
  *)
    echo "Usage: bash scripts/deploy-reader-clip-backend.sh <links|functions|enable-invite-route|rollback-invite-route>" >&2
    exit 2
    ;;
esac
