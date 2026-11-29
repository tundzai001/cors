"""Check a new MQTT account without modifying an existing station connection."""
import argparse
import getpass
import ssl
import threading
import uuid


def probe_mqtt_auth(client, host, port, username, password, timeout=10):
    """Authenticate a temporary TLS client; never publish, subscribe or set a will."""
    finished = threading.Event()
    outcome = []

    def on_connect(_client, _userdata, _flags, reason_code, _properties):
        outcome.append(not reason_code.is_failure)
        finished.set()

    client.on_connect = on_connect
    client.username_pw_set(username, password)
    client.tls_set_context(ssl.create_default_context())
    client.connect_async(host, port, keepalive=30)
    client.loop_start()
    try:
        if not finished.wait(timeout):
            raise TimeoutError('Broker did not acknowledge the TLS connection in time')
        return outcome[0]
    finally:
        client.disconnect()
        client.loop_stop()


def main():
    parser = argparse.ArgumentParser(description='Verify a new MQTT account over TLS without changing station state')
    parser.add_argument('host', help='MQTT broker host')
    parser.add_argument('--port', type=int, default=8883, help='MQTT TLS listener port')
    parser.add_argument('--timeout', type=float, default=10)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or args.timeout <= 0:
        parser.error('port must be 1–65535 and timeout must be positive')

    import paho.mqtt.client as mqtt

    username = input('MQTT username: ').strip()
    password = getpass.getpass('MQTT password: ')
    if not username or not password:
        parser.error('username and password are required')
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id='cors-probe-' + uuid.uuid4().hex)
    try:
        accepted = probe_mqtt_auth(client, args.host, args.port, username, password, args.timeout)
    except (OSError, TimeoutError) as exc:
        print(f'TLS connection failed: {type(exc).__name__}')
        return 1
    print('Authentication accepted' if accepted else 'Authentication rejected')
    return 0 if accepted else 1


if __name__ == '__main__':
    raise SystemExit(main())
