# Production documentation

Production guides for station operators, backend administrators and deployment
owners. Start with the system overview in the [repository README](../README.md).

## Operations

- [Base 4G stations](base-4g.md)
- [Caster station-status sync](caster-status-sync.md) — the two production caster
  domains use HTTP on the configured NTRIP port.
- [CORS Cục status](cors-cuc-status.md)
- [ESP32 SIM/Wi-Fi fallback](esp32-network-fallback.md)
- [Station host lock](station-host-lock.md)
- [Base receiver readback](universal-base-readback.md)
- [Public map and Mapbox](mapbox-production.md)
- [Agent/backend compatibility and rollout](../geodetic/PROTOCOL_COMPATIBILITY.md)

## Integrations

- [API keys](api-keys.md)
- [Backend API reference](../geodetic/api_docs.md)
- [Pi agent and backend protocol](../geodetic/api_pi_backend.md)
- [Public CORS commands in Zalo](zalo-public-cors.md)
- [Zalo CORS dialogue and bot deployment](zalo-local-dialogue.md)
- [Saved caster mountpoints](../cors_dashboard/backend/docs/caster-source-inventory.md)
- [Administrative unit search](../cors_dashboard/backend/docs/administrative-search.md)

## Security and maintenance

- [Trang bảo trì Aitogy Base](base-maintenance.md)
- [Security monitoring](security-monitoring.md)
- [Dependency security and CI](dependency-security.md)
- [Device-token migration](device-token-rotation.md)
- [MQTT credential migration](mqtt-credential-migration.md)

## ESP32 deployment guides

- [Firmware document index](../geodetic/esp32/docs/Readme.md)
- [ESP32 memory and NVS operations](../geodetic/esp32/docs/memory-storage.md)
- [Wi-Fi provisioning](../geodetic/esp32/docs/wifi-config.md)
- [Network and Base recovery](../geodetic/esp32/docs/network-survey-recovery.md)
- [Base 4G integration](../geodetic/esp32/docs/base-4g.md)
