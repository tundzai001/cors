# Caster station status sync

The backend sends station status to the configured Caster at
`/api/station-status`. `aitogy.com.vn` and `aitogy.click` hostnames and their
subdomains always use HTTP, as required by the current casters on port 2101,
even if a saved URL includes an `https://` prefix.

HTTP does not encrypt station status in transit. Status requests do not follow
HTTP redirects; configure the caster endpoint directly. Do not use an HTTPS
scheme for these caster domains unless their status endpoint moves to a
verified TLS port and the client is updated accordingly.

Checked on 2026-11-30: TLS negotiation failed on `aitogy.com.vn:2101` and
`aitogy.click:2101`; the `aitogy.com.vn:443` connection was refused; and the
certificate served by `aitogy.click:443` was expired. The current port 2101
status endpoints use HTTP; the backend must not initiate TLS on those ports.
