# if9-studio/.github

Shared GitHub organization profile and reusable CI/CD workflow templates for `if9-studio`.

> This repository intentionally contains **only generic, secret-free workflow definitions**. All deployment credentials, account identifiers, and environment policies stay strictly isolated inside each target repository's `production` environment.

## Reusable Workflows

### `.github/workflows/web-deploy.yml`

Single-step controlled Cloudflare Workers deployment workflow triggered explicitly by a release tag (`vX.Y.Z`) or `workflow_dispatch`:

1. Verifies that the target commit belongs to `main` and passes the 4-state release gateway anti-downgrade & D1 breaking-floor checks.
2. Builds and verifies the Worker bundle in an **unprivileged job (`Build & Verify Bundle`)** routed by default to the organization self-hosted runner `[self-hosted, Linux, ARM64, oracle-phx-ci]` (`use_self_hosted_builder: true`, conserving GitHub Actions minutes; set `use_self_hosted_builder: false` to fall back to `ubuntu-latest`), with zero production secrets, zero OIDC, `clean: true` checkout, and post-job workspace cleanup.
3. Acquires the shared Worker cutover mutex (`if9.cool/api/public/releases/cutover-lock`) via GitHub OIDC in an isolated `ubuntu-latest` `production` job (`Deploy & Verify Production`), records a D1 Time Travel restore timestamp, and applies pending remote D1 migrations with two-phase `breaking_floor` persistence.
4. Deploys the immutable Worker version via `wrangler deploy --tag <sha>` (or `wrangler versions deploy <cf_version_id>@100%` on rollback).
5. Triggers edge cache purge (when `purge_url` and `PURGE_WEBHOOK_SECRET` are provided).
6. Polls `<site_url>/api/health` (and optional Git-trusted `smoke_script` in a credential-stripped environment) to confirm the live Worker version and commit SHA match.
7. Records the live version metadata via GitHub Actions OIDC (`record-live`) and releases the cutover mutex.

#### Minimal Caller Example (`.github/workflows/deploy.yml`)

```yaml
name: Deploy

on:
  push:
    tags: ['v[0-9]+.[0-9]+.[0-9]+']
  workflow_dispatch:
    inputs:
      version:
        description: '可选：指定纯数字版本号（留空则自动顺延）'
        required: false
        type: string

permissions:
  contents: read
  id-token: write

concurrency:
  group: ${{ github.repository }}-production
  cancel-in-progress: false

jobs:
  deploy:
    uses: if9-studio/.github/.github/workflows/web-deploy.yml@main
    with:
      site_url: https://example.if9.cool
      version: ${{ inputs.version || '' }}
      cloudflare_account_id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
      purge_url: ${{ vars.PURGE_WEBHOOK_URL || '' }}
    secrets: inherit
```
