# Caster station status sync

The backend sends station status to the configured Caster at
`/api/station-status`. Bare hostnames use HTTP, as required by the current
casters on port 2101. An explicitly configured HTTPS URL uses HTTPS. Only
`aitogy.com.vn` and `aitogy.click` hostnames and their subdomains are accepted.

HTTP does not encrypt station status in transit. When TLS is installed on the
caster endpoint, configure its HTTPS URL explicitly and verify the certificate
and JSON `POST` route on that host and port. Status requests do not follow HTTP
redirects; configure the caster endpoint directly.

Checked on 2026-11-30: TLS negotiation failed on `aitogy.com.vn:2101` and
`aitogy.click:2101`; the `aitogy.com.vn:443` connection was refused; and the
certificate served by `aitogy.click:443` was expired. The current port 2101
status endpoints use HTTP; the backend must not initiate TLS on those ports.
