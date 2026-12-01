# FastRead arXiv gateway

This Nginx site is deliberately not a general proxy. It exposes only:

- `GET/HEAD /api/query`
- `GET/HEAD /abs/<arxiv-id>`
- `GET/HEAD /pdf/<arxiv-id>`
- authenticated `GET/HEAD /healthz`

Render the Nginx template with `__GATEWAY_HOST__` and `__GATEWAY_KEY__` from
private server configuration. Keep the rendered file root-readable only. Issue
the TLS certificate for the configured hostname using the `/var/www/html` webroot.

Set `ARXIV_GATEWAY_URL` and `ARXIV_GATEWAY_API_KEY` as GitHub Actions secrets for
FastDeploy, or use a private environment file for a standalone backend.

```dotenv
ARXIV_GATEWAY_URL=https://arxiv-gateway.example
ARXIV_GATEWAY_API_KEY=<shared secret>
```

The gateway caches successful API responses for 10 minutes and paper pages/PDFs
for seven days, limits each client IP to five requests per second, and returns
404 for every other path.

Install `reload-nginx.sh` under Certbot's
`/etc/letsencrypt/renewal-hooks/deploy/` directory so renewed certificates are
validated and loaded automatically.
