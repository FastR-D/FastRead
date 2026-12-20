# FastNews → FastRead batch import v1

Owner: FastRead. Sender: FastNews (`fastnews-sync` service identity).

FastNews pushes paper metadata for one of its users into one of that user's
FastRead knowledge bases and asks FastRead to download each paper's PDF from
its landing page. Metadata and knowledge-base membership are persisted
synchronously; PDF download, parsing and indexing run asynchronously as
`import_url` jobs fanned out by an `import_fastnews` orchestrator job.

## Authentication and identity

Both endpoints require `Authorization: Bearer <token>` where the token is a
FastCAS `client_credentials` access token issued to the confidential service
client `fastnews-sync` with scope `fastnews:import`, and its audience
(resources) contains the FastRead client ID. FastRead verifies the token
offline (issuer, signature, audience, scope, `service=true`, subject and
client ID equal `fastnews-sync`) and then introspects it for live revocation.

`subject` is the FastCAS identity ID. FastRead resolves it through **its own**
active `fastcas_links` row, revalidates the central link via `ResolveLink`,
and requires exactly one owner workspace. There is no email matching, no
cross-client local-account exposure and no account provisioning. Unknown or
inactive subjects return 409.

## Endpoints

### `POST /api/integrations/fastnews/knowledge-bases`

Request: `{"subject": "..."}` → 200
`{"items":[{"id":"kb-1","name":"...","description":"","paper_count":3}]}`

### `POST /api/integrations/fastnews/import`

Headers: `Idempotency-Key` required (8–120 characters, one key per batch).

Request:

```json
{"subject":"cas-subject","knowledge_base_id":"kb-1","organize":false,
 "papers":[{"external_id":"news-1","title":"...","authors":["A","B"],
            "abstract":"...","url":"https://arxiv.org/abs/2401.00001",
            "venue":"USENIX Security","year":"2026"}]}
```

Validation: 1–100 papers; `external_id` required (≤200) and unique within the
batch; `title` 1–300; `abstract` ≤800 (truncated); `venue` ≤80 (truncated);
`year` ≤8 (truncated); `url` optional HTTP(S) without credentials (≤2048,
invalid → 422). The knowledge base must belong to the resolved workspace.
Any invalid paper rejects the whole batch with 422; nothing is written.

Success: 200

```json
{"knowledge_base_id":"kb-1","batch_job_id":"job-1",
 "results":[{"external_id":"news-1","paper_id":"p1","created":true,"pdf":"queued"}]}
```

`pdf` is `queued` (download will be scheduled), `has_pdf` (the paper already
has a document version) or `no_url` (metadata only; no downloadable address).

## Idempotency and dedupe

The orchestrator job's dedupe key is derived from `Idempotency-Key`. Replaying
the same key with the same body returns the existing batch job; reusing the
key with a different body returns 409. Papers dedupe by
`identity=fastnews:<external_id>` (URL hash and title hash fallbacks) inside
the workspace; re-importing updates metadata and keeps the existing document
version and knowledge-base origin. Papers already in the knowledge base with
another origin keep that origin.

## Asynchronous download

Each paper without a document version and with a URL gets a non-billable
`import_url` child job (dedupe key `fastnews-import:<paper_id>:<kb_id>`)
carrying `origin=fastnews`. FastRead's existing pipeline downloads the PDF
(arXiv `abs→pdf` conversion, `citation_pdf_url` discovery, redirect
validation), extracts pages with Poppler, attaches a `document_versions` row
to the pre-created paper and indexes it. The orchestrator fans out children
while the per-workspace queue keeps headroom (it stops queueing at 20
queued/running jobs and resumes as slots free), then re-schedules itself
every 60 seconds until every paper is settled. Failures are terminal per
paper and summarized in the orchestrator result; the metadata stays in the
knowledge base awaiting a manual PDF upload. Re-importing with a new
`Idempotency-Key` retries failed downloads.

The existing knowledge-base behavior `book_questions` job (one billable model
task per knowledge base while its description is empty) still triggers after
the first successful import, independent of the `organize` flag. With
`organize:true` each imported paper also enqueues one billable `organize` job.

## Errors

| Status | Meaning |
| --- | --- |
| 400 | missing/invalid `Idempotency-Key` or malformed request |
| 401 | missing/invalid `fastnews-sync` service token |
| 403 | introspection failed or the subject's FastCAS binding changed |
| 409 | subject not linked in FastRead, binding changed, no unique owner workspace, or idempotency-key conflict |
| 422 | invalid papers or knowledge base not in the user's workspace |
| 429 | workspace job queue is full or the queue-depth guard rejected the batch |

All error bodies are `{"detail":"..."}` with user-safe Chinese messages.
