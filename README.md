# if9-studio/.github

Shared GitHub organization profile and reusable CI/CD workflow templates for `if9-studio`.

> This repository intentionally contains **only generic, secret-free workflow definitions**. All deployment credentials, account identifiers, and environment policies stay strictly isolated inside each target repository's `production` environment.

## Reusable Workflows

### `.github/workflows/web-deploy.yml`

Single-step controlled Cloudflare Workers deployment workflow triggered explicitly by a release tag (`vX.Y.Z`) or `workflow_dispatch`:

1. Verifies that any `vX.Y.Z` tag commit is an ancestor of `main`.
2. Builds the application in a credential-free step and runs optional bundle verification.
3. Records a D1 Time Travel restore timestamp and applies pending remote D1 migrations (when configured in `wrangler.jsonc`).
4. Deploys the immutable Worker version via `wrangler deploy`.
5. Triggers edge cache purge (when `purge_url` and `PURGE_WEBHOOK_SECRET` are provided).
6. Polls `<site_url>/api/health` to confirm the live Worker version matches the newly deployed version.
7. Records the live version metadata via GitHub Actions OIDC (`record-live`).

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
