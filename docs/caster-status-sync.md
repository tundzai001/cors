# Caster station status sync

The backend sends station status to the configured Caster at
`/api/station-status`. The URL must use HTTPS with a valid certificate; plain
HTTP endpoints are skipped. Only `aitogy.com.vn` and `aitogy.click` hostnames
are accepted.

Before enabling status sync, verify TLS on the exact configured host and port
and confirm that the endpoint accepts the backend's JSON `POST`. A successful
TLS handshake alone does not prove the route or request is accepted. Do not
restore HTTP fallback to work around a missing certificate.

Checked on 2026-11-30: TLS negotiation failed on `aitogy.com.vn:2101` and
`aitogy.click:2101`; the `aitogy.com.vn:443` connection was refused; and the
certificate served by `aitogy.click:443` was expired. Status notifications
therefore remain unavailable until the production Caster endpoints serve a
valid certificate and expose the route over HTTPS.
