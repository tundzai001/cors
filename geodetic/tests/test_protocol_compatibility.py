"""Mixed-version license and command checks without hardware or app startup."""
import ast
import asyncio
import base64
from collections import OrderedDict
import importlib.util
import json
import logging
import math
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time
from types import SimpleNamespace
import urllib.parse
import unittest
from unittest.mock import AsyncMock, Mock, patch
from queue import Empty, Full, Queue
from agent_test_support import load_agent

ROOT = Path(__file__).resolve().parents[2]
AGENT = ROOT / 'geodetic/agent_universal.py'


def load_functions(path, names, scope):
    tree = ast.parse(path.read_text())
    nodes = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
             and node.name in names]
    assert len(nodes) == len(names)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), 'exec'), scope)
    return scope


class ProtocolCompatibilityTests(unittest.IsolatedAsyncioTestCase):
    def test_mqtt_message_callback_handles_ack_queue_limit_and_loop_failure(self):
        source = ROOT / 'geodetic/agent_universal.py'
        coroutines = []

        async def process(*args):
            return None

        def create_command(*args):
            coroutine = process(*args)
            coroutines.append(coroutine)
            return coroutine

        class CompletedFuture:
            def add_done_callback(self, callback):
                callback(self)

            def result(self):
                return None

        def schedule(coroutine, loop):
            coroutine.close()
            return CompletedFuture()

        scope = {
            'asyncio': SimpleNamespace(run_coroutine_threadsafe=schedule),
            'json': json,
            'logging': Mock(),
            'threading': threading,
            'mqtt_command_pending_lock': threading.Lock(),
            'mqtt_command_pending_count': 0,
            'mqtt_command_queue_drops': 0,
            'MQTT_MAX_PENDING_COMMANDS': 1,
            'process_command': create_command,
        }
        callback = load_agent({'_mqtt_message_callback'}, scope, source)['_mqtt_message_callback'](
            object(), ['pi/devices/A/command'], 'pi/devices/A/control-ack'
        )
        failover = SimpleNamespace(record_ack=Mock())
        userdata = {'agent': SimpleNamespace(control_plane_failover=failover), 'gnss_reader': object()}
        client = object()

        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/control-ack', retain=False,
                                                    payload=b'{"type":"control_plane_ack"}'))
        failover.record_ack.assert_called_once_with('mqtt', {'type': 'control_plane_ack'}, retained=False)
        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/command', retain=True, payload=b'{}'))
        self.assertEqual(scope['mqtt_command_pending_count'], 0)

        scope['mqtt_command_pending_count'] = 1
        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/command', retain=False, payload=b'{}'))
        self.assertEqual(scope['mqtt_command_queue_drops'], 1)
        self.assertEqual(coroutines, [])

        scope['mqtt_command_pending_count'] = 0
        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/command', retain=False, payload=b'{}'))
        self.assertEqual(len(coroutines), 1)
        self.assertEqual(scope['mqtt_command_pending_count'], 0)

        def schedule_failure(coroutine, loop):
            raise RuntimeError('event loop stopped')

        scope['asyncio'].run_coroutine_threadsafe = schedule_failure
        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/command', retain=False, payload=b'{}'))
        self.assertEqual(scope['mqtt_command_pending_count'], 0)
        self.assertIsNone(coroutines[-1].cr_frame)

        callback(client, userdata, SimpleNamespace(topic='pi/devices/A/command', retain=False, payload=b'{'))
        scope['logging'].exception.assert_called()

    def test_geotek_status_retained_and_mismatched_topics_cannot_dispatch(self):
        path = ROOT / 'geodetic/geotek_daithanh_aitogy.py'
        dispatch = Mock()
        scope = load_functions(path, {'_process_mqtt_control_message', '_control_serial'}, {
            'logging': logging, '_decode_control_payload': lambda msg: json.loads(msg.payload),
            '_fresh_control_command': lambda payload: ('command-id-123456', 1200, 1000),
            '_remember_control_command': lambda *args: True,
            '_reject_readonly_device': lambda *args: False,
            '_dispatch_device_command': dispatch,
        })
        payload = json.dumps({'serial': 'A', 'command': 'EXECUTE_RAW_COMMANDS'}).encode()
        for topic, retained in [('pi/devices/A/status', False), ('pi/devices/A/command', True),
                                ('pi/devices/B/command', False)]:
            scope['_process_mqtt_control_message'](None, SimpleNamespace(topic=topic, retain=retained, payload=payload),
                                                    {}, OrderedDict(), threading.Lock(), set())
        dispatch.assert_not_called()
        scope['_process_mqtt_control_message'](None, SimpleNamespace(topic='pi/devices/A/command', retain=False, payload=payload),
                                                {}, OrderedDict(), threading.Lock(), set())
        dispatch.assert_called_once()

    def test_geotek_replay_cache_expires_entries_under_lock(self):
        scope = load_functions(ROOT / 'geodetic/geotek_daithanh_aitogy.py',
                               {'_prune_control_command_ids', '_remember_control_command'},
                               {'logging': logging, '_save_control_command_ids': Mock()})
        seen = OrderedDict([('expired', 999)])
        lock = threading.Lock()
        self.assertTrue(scope['_remember_control_command']('new', 1200, 1000, seen, lock))
        self.assertEqual(list(seen), ['new'])
        self.assertFalse(scope['_remember_control_command']('new', 1200, 1000, seen, lock))

    def test_geotek_replay_ids_survive_restart_and_disk_failure_rejects_command(self):
        with tempfile.TemporaryDirectory() as directory:
            scope = load_functions(ROOT / 'geodetic/geotek_daithanh_aitogy.py',
                                   {'_decode_control_command_entry', '_load_control_command_ids',
                                    '_save_control_command_ids',
                                    '_prune_control_command_ids', '_remember_control_command'},
                                   {'os': os, 'tempfile': tempfile, 'json': json, 're': re, 'logging': logging,
                                    'OrderedDict': OrderedDict, 'time': SimpleNamespace(time=lambda: 1000),
                                    'SCRIPT_DIR': directory, 'CONTROL_REPLAY_PATH': str(Path(directory) / 'replay.json')})
            seen = scope['_load_control_command_ids']()
            lock = threading.Lock()
            command_id = 'command-id-123456'
            self.assertTrue(scope['_remember_control_command'](command_id, 1350, 1000, seen, lock))
            restored = scope['_load_control_command_ids']()
            self.assertFalse(scope['_remember_control_command'](command_id, 1350, 1000, restored, lock))
            with patch.object(os, 'replace', side_effect=OSError('disk unavailable')):
                self.assertFalse(scope['_remember_control_command']('another-id-123456', 1200, 1000, restored, lock))
            self.assertNotIn('another-id-123456', restored)

    def test_geotek_replay_cache_loader_discards_invalid_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            cache_path = Path(directory) / 'replay.json'
            cache_path.write_text(json.dumps([
                ['valid-command-id-1234', 1200],
                ['bad id', 1200],
                ['expired-command-id-1234', 999],
                ['far-future-command-id-1234', 2000],
                ['missing-expiry'],
            ]), encoding='utf-8')
            scope = load_functions(
                ROOT / 'geodetic/geotek_daithanh_aitogy.py',
                {'_decode_control_command_entry', '_load_control_command_ids'},
                {'os': os, 'json': json, 're': re, 'logging': logging,
                 'OrderedDict': OrderedDict, 'time': SimpleNamespace(time=lambda: 1000),
                 'CONTROL_REPLAY_PATH': str(cache_path)},
            )
            self.assertEqual(scope['_load_control_command_ids'](), OrderedDict([('valid-command-id-1234', 1200)]))

    def test_replay_cache_entries_are_validated_and_expired_entries_are_ignored(self):
        scope = load_functions(AGENT, {'_decode_seen_command_entry'}, {'re': re})
        decode = scope['_decode_seen_command_entry']
        command_id = 'command-id-123456'
        self.assertEqual(decode([command_id, '1200'], 1000), (command_id, 1200))
        self.assertIsNone(decode([command_id, 999], 1000))
        self.assertIsNone(decode(['bad id', 1200], 1000))
        self.assertIsNone(decode(['short', 1200], 1000))
        self.assertIsNone(decode({'id': command_id}, 1000))

    def test_replay_cache_persists_and_restores_unexpired_command_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'command_replay_cache.json'
            ready_path = Path(str(path) + '.ready')
            scope = load_functions(AGENT, {'_decode_seen_command_entry', '_ensure_command_replay_ready_marker',
                                           '_load_seen_command_ids', '_persist_seen_command_ids'}, dict(
                re=re, json=json, os=os, tempfile=tempfile, logging=logging, OrderedDict=OrderedDict,
                time=SimpleNamespace(time=lambda: 1000),
                COMMAND_REPLAY_CACHE_PATH=str(path),
                COMMAND_REPLAY_CACHE_READY_PATH=str(ready_path),
                command_replay_cache_healthy=True,
                seen_command_ids=OrderedDict([('command-id-123456', 1300)]),
            ))
            scope['_persist_seen_command_ids']()
            scope['seen_command_ids'] = OrderedDict()
            restored = scope['_load_seen_command_ids']()
            self.assertEqual(restored, OrderedDict([('command-id-123456', 1300)]))
            self.assertEqual(set(Path(directory).iterdir()), {path, ready_path})

    def test_missing_or_corrupt_replay_cache_after_initialization_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            for corrupt in (False, True):
                with self.subTest(corrupt=corrupt):
                    path = Path(directory) / f'command_replay_cache_{corrupt}.json'
                    ready_path = Path(str(path) + '.ready')
                    ready_path.write_text('ready', encoding='ascii')
                    if corrupt:
                        path.write_text('{', encoding='utf-8')
                    scope = load_functions(
                        AGENT,
                        {'_ensure_command_replay_ready_marker', '_load_seen_command_ids'},
                        dict(os=os, json=json, tempfile=tempfile, logging=logging,
                             OrderedDict=OrderedDict, re=re,
                             time=SimpleNamespace(time=lambda: 1000),
                             COMMAND_REPLAY_CACHE_PATH=str(path),
                             COMMAND_REPLAY_CACHE_READY_PATH=str(ready_path),
                             command_replay_cache_healthy=True),
                    )
                    self.assertEqual(scope['_load_seen_command_ids'](), OrderedDict())
                    self.assertFalse(scope['command_replay_cache_healthy'])

    async def test_unhealthy_replay_cache_rejects_commands_before_dispatch(self):
        record = Mock()
        send_status = AsyncMock()
        scope = load_functions(AGENT, {'_accept_command_envelope'}, dict(
            time=SimpleNamespace(time=lambda: 1000), command_replay_cache_healthy=False,
            _record_command_result=record, send_status=send_status,
        ))
        accepted = await scope['_accept_command_envelope'](
            'REBOOT', 'mqtt', 'command-id-123456',
            {'issued_at': 1000, 'expires_at': 1300}, object(), object(),
        )
        self.assertFalse(accepted)
        self.assertEqual(record.call_args.args[3], 'command replay cache unavailable')
        send_status.assert_awaited_once()

    def test_status_does_not_publish_numbered_password_aliases(self):
        for path in (AGENT, ROOT / 'geodetic/geotek_daithanh_aitogy.py'):
            scope = load_functions(path, {'_status_safe_config'}, {'re': re})
            config = {'nested': [{'pass1': 'secret', 'pwd2': 'secret', 'mk3': 'secret',
                                  'password4': 'secret', 'mountpoint1': 'BASE'}]}
            result = scope['_status_safe_config'](config)
            self.assertEqual(result, {'nested': [{'mountpoint1': 'BASE'}]})

    async def test_rotation_stages_token_without_restarting_or_stopping_services(self):
        with tempfile.TemporaryDirectory() as directory:
            license_path = str(Path(directory) / 'license.key')
            Path(license_path).write_text('old-key')
            socket = SimpleNamespace(close=AsyncMock())
            scope = load_functions(AGENT, {'_write_secret_file', '_handle_command_rotate_device_token'},
                                   dict(asyncio=asyncio, os=os, tempfile=tempfile, re=re,
                                        LICENSE_PATH=license_path, BACKEND_WS_SCHEME='wss',
                                        PENDING_LICENSE_PATH=license_path + '.pending',
                                        active_websocket_connection=socket))
            token = 'dt_' + 'x' * 43
            context = {'source': 'websocket', 'payload': {'license_key': token}}
            await scope['_handle_command_rotate_device_token'](context)
            self.assertEqual(Path(license_path).read_text(), 'old-key')
            self.assertEqual(Path(license_path + '.pending').read_text(), token)
            socket.close.assert_awaited_once()
            with self.assertRaises(ValueError):
                await scope['_handle_command_rotate_device_token']({**context, 'source': 'mqtt'})
            self.assertEqual(Path(license_path).read_text(), 'old-key')

    async def test_pending_token_is_committed_only_after_websocket_accepts(self):
        with tempfile.TemporaryDirectory() as directory:
            license_path = str(Path(directory) / 'license.key')
            token = 'dt_' + 'x' * 43
            Path(license_path).write_text('old-key')
            Path(license_path + '.pending').write_text(token)
            socket = SimpleNamespace(send=AsyncMock())
            class Connection:
                async def __aenter__(self):
                    return socket
                async def __aexit__(self, *args):
                    return False
            async def no_messages():
                if False:
                    yield None
            class Socket:
                send = socket.send
                def __aiter__(self):
                    return no_messages()
            socket = Socket()
            scope = load_functions(AGENT, {'_write_secret_file', '_write_license_key', '_run_secondary_websocket'},
                                   dict(asyncio=asyncio, os=os, tempfile=tempfile, json=json, logging=logging,
                                        websockets=SimpleNamespace(connect=lambda *a, **kw: Connection()),
                                        LICENSE_PATH=license_path, BACKEND_WS_SCHEME='wss',
                                        PENDING_LICENSE_PATH=license_path + '.pending',
                                        _set_transport_state=Mock(), send_status=AsyncMock()))
            await scope['_run_secondary_websocket']('safe', 'uri', None, None, None, token)
            self.assertEqual(Path(license_path).read_text(), token)
            self.assertFalse(Path(license_path + '.pending').exists())

            Path(license_path).write_text('old-key')
            Path(license_path + '.pending').write_text(token)
            class FailedConnection:
                async def __aenter__(self):
                    raise ConnectionError('offline')
                async def __aexit__(self, *args):
                    return False
            scope['websockets'].connect = lambda *a, **kw: FailedConnection()
            with self.assertRaises(ConnectionError):
                await scope['_run_secondary_websocket']('safe', 'uri', None, None, None, token)
            self.assertEqual(Path(license_path).read_text(), 'old-key')
            self.assertEqual(Path(license_path + '.pending').read_text(), token)

    def test_license_write_preserves_old_key_when_replace_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            license_path = Path(directory) / 'license.key'
            license_path.write_text('old-key')
            scope = load_functions(AGENT, {'_write_license_key', '_write_secret_file'},
                                   dict(os=os, tempfile=tempfile, LICENSE_PATH=license_path))
            with patch.object(os, 'replace', side_effect=OSError('disk failure')):
                with self.assertRaises(OSError):
                    scope['_write_license_key']('new-key')
            self.assertEqual(license_path.read_text(), 'old-key')
            self.assertEqual(list(Path(directory).iterdir()), [license_path])
            scope['_write_license_key']('new-key')
            self.assertEqual(license_path.read_text(), 'new-key')

    def test_old_and_new_licenses_match_backend_and_agent(self):
        spec = importlib.util.spec_from_file_location('license_manager', ROOT / 'cors_dashboard/backend/app/license_manager.py')
        backend = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(backend)
        scope = load_functions(AGENT, {'generate_pi_license_base', 'get_license_code_from_string',
                                      'is_valid_license_key', 'license_is_valid'}, dict(math=math, re=re))
        serial = 'LP_E051D80E3511'
        legacy = backend.get_license_code_from_string(backend.generate_pi_license_base(serial))
        modern = backend.generate_device_token()
        for token in (legacy, modern):
            self.assertTrue(scope['is_valid_license_key'](token, serial))
            self.assertTrue(backend.is_compatible_device_token(token, serial))
            self.assertEqual(backend.get_or_create_device_token(serial, token), token)
            with tempfile.TemporaryDirectory() as directory:
                license_path = Path(directory) / 'license.key'
                license_path.write_text(token)
                scope.update(LICENSE_PATH=license_path, get_machine_serial=lambda: serial)
                self.assertTrue(scope['license_is_valid']())
        for token in ('', 'dt_short', '1234567890', 'invalid'):
            self.assertFalse(scope['is_valid_license_key'](token, serial))
            self.assertFalse(backend.is_compatible_device_token(token, serial))
        self.assertFalse(scope['is_valid_license_key'](legacy, 'XYZ7654321'))
        self.assertTrue(backend.is_device_token(backend.get_or_create_device_token(serial, None)))

    def test_default_websocket_host_and_tls(self):
        tree = ast.parse(AGENT.read_text())
        names = {'BACKEND_HOST', 'BACKEND_WS_HOST', 'BACKEND_WS_SCHEME', 'BACKEND_WS_PORT'}
        nodes = [node for node in tree.body if isinstance(node, ast.Assign)
                 and any(isinstance(t, ast.Name) and t.id in names for t in node.targets)]
        scope = {'os': SimpleNamespace(getenv=lambda key, default=None: default), 'DEFAULT_BACKEND_HOST': 'aitogy.click'}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(AGENT), 'exec'), scope)
        self.assertEqual((scope['BACKEND_WS_HOST'], scope['BACKEND_WS_SCHEME'], scope['BACKEND_WS_PORT']),
                         ('base.aitogy.com', 'wss', 443))
        self.assertEqual(scope['BACKEND_HOST'], 'aitogy.click')

    def test_websocket_log_uri_excludes_auth_token(self):
        scope = load_functions(AGENT, {'_websocket_urls'}, dict(
            BACKEND_WS_SCHEME='wss', BACKEND_WS_HOST='backend.example',
            BACKEND_WS_PORT=443, MACHINE_SERIAL='LP_001122334455', urllib=urllib,
        ))
        token = 'synthetic-secret-token'
        safe_uri, request_uri = scope['_websocket_urls'](token)
        self.assertEqual(safe_uri, 'wss://backend.example:443/ws/pi/LP_001122334455')
        self.assertNotIn(token, safe_uri)
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(request_uri).query), {'token': [token]})

    def test_plaintext_websocket_requires_explicit_opt_in(self):
        scope = load_functions(AGENT, {'_websocket_urls'}, dict(
            BACKEND_WS_SCHEME='ws', BACKEND_WS_HOST='backend.example',
            BACKEND_WS_PORT=8000, MACHINE_SERIAL='LP_001122334455', urllib=urllib,
            ALLOW_INSECURE_AGENT_WS=False,
        ))
        with self.assertRaisesRegex(ValueError, 'requires ALLOW_INSECURE_AGENT_WS'):
            scope['_websocket_urls']('synthetic-token')

        scope['ALLOW_INSECURE_AGENT_WS'] = True
        safe_uri, request_uri = scope['_websocket_urls']('synthetic-token')
        self.assertEqual(safe_uri, 'ws://backend.example:8000/ws/pi/LP_001122334455')
        self.assertTrue(request_uri.startswith(safe_uri + '?token='))

        scope['BACKEND_WS_SCHEME'] = 'ftp'
        with self.assertRaisesRegex(ValueError, 'must be ws or wss'):
            scope['_websocket_urls']('synthetic-token')

    async def test_dispatch_envelope_fallback_and_freshness(self):
        class HTTPException(Exception):
            def __init__(self, status_code, detail):
                self.status_code = status_code
        mqtt = SimpleNamespace(is_connected=lambda: True)
        handler = SimpleNamespace(publish_message=Mock(), get_device_metadata=AsyncMock(return_value={}))
        manager = SimpleNamespace(send_personal_message=AsyncMock(return_value=False))
        scope = load_functions(ROOT / 'cors_dashboard/backend/app/command_dispatcher.py', {'send_command_to_pi'},
                               dict(json=json, logging=logging, secrets=secrets,
                                    time=SimpleNamespace(time=lambda: 1000), mqtt_client=mqtt,
                                    mqtt_handler=handler, pi_manager=manager, HTTPException=HTTPException,
                                    SimpleNamespace=SimpleNamespace, is_readonly_base=Mock(return_value=False)))
        original = {'command': 'PROVISION_DEVICE', 'payload': {'name': 'New name'}}
        result = await scope['send_command_to_pi']('test-device', original)
        self.assertEqual(result['channel'], 'mqtt')
        envelope = json.loads(handler.publish_message.call_args.args[1])
        self.assertEqual(original, {'command': 'PROVISION_DEVICE', 'payload': {'name': 'New name'}})
        self.assertEqual(envelope['payload'], original['payload'])
        self.assertRegex(envelope['command_id'], r'^[A-Za-z0-9_-]{16,100}$')
        self.assertEqual((envelope['issued_at'], envelope['expires_at']), (1000, 1300))
        # Run the real agent's ingress validation up to payload validation.
        record = Mock()
        agent_scope = load_functions(AGENT, {'process_command', '_process_command',
                                           '_extract_command_payload', '_accept_command_envelope',
                                           '_validate_received_command'}, dict(
            asyncio=asyncio, command_execution_lock=asyncio.Lock(),
            AgentManager=object, GNSSReader=object, mqtt=SimpleNamespace(Client=object),
            time=SimpleNamespace(time=lambda: 1000), re=re, logging=logging,
            _record_command_result=record, send_status=AsyncMock(),
            command_replay_cache_healthy=True,
            seen_command_ids=OrderedDict(),
            _persist_seen_command_ids=Mock(),
            _validate_command_payload=lambda *args: (False, 'stop after envelope validation'),
        ))
        await agent_scope['process_command']('mqtt', envelope, object(), None, mqtt)
        self.assertIn(envelope['command_id'], agent_scope['seen_command_ids'])
        record.reset_mock()
        await agent_scope['process_command']('mqtt', envelope, object(), None, mqtt)
        self.assertEqual(record.call_args.args[3], 'replayed command id')
        expired = {**envelope, 'command_id': secrets.token_urlsafe(18), 'expires_at': 999}
        await agent_scope['process_command']('mqtt', expired, object(), None, mqtt)
        self.assertNotIn(expired['command_id'], agent_scope['seen_command_ids'])
        handler.publish_message.side_effect = ConnectionError('publish failed')
        manager.send_personal_message.return_value = True
        result = await scope['send_command_to_pi']('test-device', original)
        self.assertEqual(result['channel'], 'websocket')
        manager.send_personal_message.return_value = False
        with self.assertRaises(HTTPException) as error:
            await scope['send_command_to_pi']('test-device', original)
        self.assertEqual(error.exception.status_code, 503)

    def test_agent_command_validators_reject_bad_caster_and_raw_command_fields(self):
        scope = load_functions(AGENT, {'_validate_auto_base_payload', '_validate_raw_commands_payload'}, {
            'base64': base64,
        })
        validate_base = scope['_validate_auto_base_payload']
        valid = {'ip': 'caster.test', 'port': 2101, 'user': 'rover', 'password': 'secret', 'mountpoint': 'BASE'}
        self.assertIsNone(validate_base(valid))
        for payload, error in (
            ({**valid, 'enable_itrf_vn2000_transform': 'true'}, 'must be a boolean'),
            ({**valid, 'ip': ''}, 'missing CORS'),
            ({**valid, 'password': ''}, 'missing CORS'),
            ({**valid, 'port': 'invalid'}, 'invalid CORS port'),
            ({**valid, 'port': 65536}, 'invalid CORS port'),
            ({**valid, 'user': 'rover\r\nSOURCE injected'}, 'invalid CORS connection fields'),
        ):
            self.assertIn(error, validate_base(payload))

        agent = SimpleNamespace(detected_chip={'port': 'COM3'})
        validate_commands = scope['_validate_raw_commands_payload']
        encoded = base64.b64encode(b'config').decode()
        self.assertIsNone(validate_commands({'commands_b64': [encoded]}, agent))
        self.assertEqual(validate_commands({'commands_b64': []}, agent), 'missing payload.commands_b64')
        self.assertEqual(validate_commands({'commands_b64': ['%%%']}, agent), 'raw command is not valid base64')
        self.assertEqual(validate_commands({'commands_b64': ['x' * 4097]}, agent), 'invalid raw command item')
        self.assertEqual(validate_commands({'commands_b64': [encoded] * 201}, agent), 'too many raw commands')
        self.assertEqual(validate_commands({'commands_b64': [encoded]}, SimpleNamespace(detected_chip={})),
                         'no detected serial port')

    async def test_device_lock_command_success_failure_and_unlock_paths(self):
        record = Mock()
        send_status = AsyncMock()
        unlock_event = SimpleNamespace(set=Mock())
        scope = load_functions(AGENT, {'_handle_device_lock_commands'}, {
            'create_remote_lock': Mock(side_effect=[True, False]),
            'is_remote_locked': Mock(return_value=False),
            'remove_remote_lock': Mock(side_effect=[True, False]),
            'current_state': 'LOCKED', 'remote_unlock_event': unlock_event,
            'get_device_lock_status': Mock(return_value={'locked_servers': [1]}),
            '_record_command_result': record, 'send_status': send_status, 'logging': logging,
        })
        handle = scope['_handle_device_lock_commands']
        agent = object(); mqtt = object()
        self.assertTrue(await handle('LOCK_DEVICE', 'mqtt', {'locked_servers': [1]}, 'lock-ok', agent, mqtt))
        self.assertEqual(record.call_args.args[2:4], ('success', 'device locked'))
        unlock_event.set.assert_called_once()
        self.assertTrue(await handle('LOCK_DEVICE', 'mqtt', {}, 'lock-error', agent, mqtt))
        self.assertEqual(record.call_args.args[2:4], ('error', 'failed to create remote lock'))
        self.assertTrue(await handle('UNLOCK_DEVICE', 'mqtt', {}, 'unlock-ok', agent, mqtt))
        self.assertEqual(record.call_args.args[2:4], ('success', 'device unlocked'))
        self.assertTrue(await handle('UNLOCK_DEVICE', 'mqtt', {}, 'unlock-error', agent, mqtt))
        self.assertEqual(record.call_args.args[2:4], ('error', 'failed to remove remote lock'))
        self.assertFalse(await handle('RESET', 'mqtt', {}, 'other', agent, mqtt))
        self.assertEqual(send_status.await_count, 4)

    def test_agent_freshness_and_gga_helpers_cover_rejection_boundaries(self):
        fresh_scope = load_functions(ROOT / 'geodetic/geotek_daithanh_aitogy.py', {'_fresh_control_command'}, {
            'time': SimpleNamespace(time=lambda: 1000), 're': re, 'logging': logging,
        })
        fresh = fresh_scope['_fresh_control_command']
        valid = {'command_id': 'command-id-123456', 'issued_at': 1000, 'expires_at': 1200}
        self.assertEqual(fresh(valid), ('command-id-123456', 1200, 1000))
        for update in (
            {'command_id': 'short'},
            {'issued_at': 1061},
            {'issued_at': 699},
            {'expires_at': 999},
            {'expires_at': 1301},
            {'issued_at': 'invalid'},
        ):
            self.assertIsNone(fresh({**valid, **update}))

        parse_scope = load_functions(AGENT, {'_parse_gga_position'}, {
            '_gga_ellipsoid_position': lambda parts, lat, lon: (lat, lon, float(parts[9]) + 2),
        })
        parse = parse_scope['_parse_gga_position']
        self.assertEqual(parse(['GPGGA', '', '2230.0', 'S', '10530.0', 'W', '', '', '', '10']),
                         (-22.5, -105.5, 12.0))
        self.assertEqual(parse(['GPGGA', '', '', 'N', '10530.0', 'E', '', '', '', '10']), (None, None, None))
        self.assertEqual(parse(['GPGGA', '', 'bad', 'N', '10530.0', 'E', '', '', '', '10']), (None, None, None))

    def test_dispatch_rtcm_updates_metrics_queues_and_applies_backpressure(self):
        datum = Mock()
        telemetry = Mock()
        mqtt_queue = Queue()
        subscribers = Queue(maxsize=2)
        subscribers.put_nowait(b'old-1'); subscribers.put_nowait(b'old-2')
        scope = load_functions(AGENT, {'dispatch_rtcm_data'}, {
            'time': SimpleNamespace(time=lambda: 2.0), 'threading': threading,
            'rtcm_input_stats_lock': threading.Lock(), 'rtcm_input_window_bytes': 0,
            'rtcm_input_window_start_ts': 0.0, 'rtcm_input_bps': 0,
            'rtcm_mqtt_queue': mqtt_queue, 'rtcm_stream_active_flag': False,
            'subscriber_lock': threading.Lock(), 'rtcm_subscribers': [subscribers],
            '_update_datum_from_rtcm_packet': datum, '_telemetry_inc': telemetry,
            'Full': Full, 'Empty': Empty,
        })
        scope['dispatch_rtcm_data'](b'frame')
        datum.assert_called_once_with(b'frame')
        self.assertEqual(mqtt_queue.get_nowait(), b'frame')
        self.assertEqual(subscribers.qsize(), 2)
        self.assertEqual(scope['rtcm_input_bps'], 2)
        scope['rtcm_stream_active_flag'] = True
        scope['dispatch_rtcm_data'](b'next-frame')
        self.assertEqual(subscribers.get_nowait(), b'next-frame')
        self.assertEqual(subscribers.qsize(), 0)
        telemetry.assert_called_once_with('queue', 'rtcm_dispatch_drops')


if __name__ == '__main__':
    unittest.main()
