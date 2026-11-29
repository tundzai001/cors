# Device token rotation

Deploy the database migration and update every backend worker first. Update a Pi to an agent version
that advertises `token_rotation_capability` before rotating that Pi. Installing
an updated agent may require its normal restart; token rotation itself does not
restart the agent or its NTRIP workers. Existing agents remain supported and
cannot be selected until they advertise the capability over WSS.

For an administrator with `MANAGE_LICENSE`, inspect one station with
`GET /api/devices/{serial}/rotate-token`. Proceed only when `agent_ready` is
true. Start or retry with `POST /api/devices/{serial}/rotate-token`. A `pending`
response means the command was sent, not that rotation finished. Poll the GET
endpoint until `pending` is false and `secure_token` is true, then confirm
station telemetry and correction streaming before proceeding to another station.
The endpoints never return either token.
If the backend runs multiple workers, the POST must reach the worker holding
that station's WebSocket; otherwise it returns 409 and leaves the token intact.
The backend must see the WebSocket scheme as `wss`; configure the trusted
reverse proxy to forward the original scheme and do not trust headers from
arbitrary clients. Otherwise the agent is not marked ready for rotation.

The backend keeps the old token while the new token is pending. The agent writes
the new token to a separate file, reconnects its control WebSocket and retains
its old token until the new connection succeeds. The server promotes the new
token only after that connection authenticates. A failed send can be retried
with the same pending token. If the candidate connection fails, the agent tries
its old token; retry the POST when the agent is connected again. Pending tokens
survive a backend or agent restart. Do not delete the pending file or database
column during a rotation. The existing MQTT credentials are not rotated by this
process and remain a separate security issue.

An older backend cannot accept a pending token. Roll back the backend only after
all pending rotations are complete; a Pi will otherwise fall back to its old
token when possible. This process must be verified on a test station before a
production rollout; network and hardware continuity cannot be guaranteed by
offline tests alone.

Legacy tokens are predictable, so authentication with one cannot prove that
the connected peer is the intended station. Verify each station and its
connection through a trusted independent channel before starting rotation;
this mechanism alone does not prevent an attacker with a legacy token from
impersonating a station. Restrict access to the backend during migration.
