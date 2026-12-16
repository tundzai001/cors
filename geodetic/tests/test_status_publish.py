"""Exercise heartbeat publishing without starting hardware or network services."""
import ast
import asyncio
import copy
import json
import logging
import math
from pathlib import Path
from threading import Lock
from types import MethodType, SimpleNamespace
import time
import unittest
from unittest.mock import AsyncMock, Mock


class StatusPublishTests(unittest.IsolatedAsyncioTestCase):
    async def test_publish_acknowledged_rejected_and_timed_out(self):
        source = Path(__file__).resolve().parents[1] / 'agent_universal.py'
        tree = ast.parse(source.read_text())
        functions = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                     and node.name in ('send_status', 'receiver_base_system_info', '_attach_cached_system_info',
                                       '_update_status_telemetry', '_send_status_websocket', '_send_status_mqtt')]
        initialization = asyncio.Event()
        initialization.set()
        scope = dict(
            asyncio=asyncio, json=json, logging=logging, time=time, copy=copy,
            AgentManager=object, mqtt=SimpleNamespace(Client=object, MQTT_ERR_SUCCESS=0),
            initialization_complete=initialization, STATUS_SEQUENCE=0,
            STATUS_BOOT_ID='test-boot', MACHINE_SERIAL='test-device',
            active_websocket_connection=None, get_cached_system_info=lambda: {'memory': {'percent': 59}},
            transport_status={'mqtt_broker': 'test-broker'},
            receiver_base_system_info=lambda agent: {'receiver_base_readback': agent.receiver_base_readback},
            get_device_lock_status=lambda: {},
        )
        functions = [node for node in functions if node.name != 'receiver_base_system_info']
        exec(compile(ast.Module(body=functions, type_ignores=[]), str(source), 'exec'), scope)
        agent = SimpleNamespace(
            get_full_status=lambda: {'status': 'awaiting_license'},
            control_plane_failover=SimpleNamespace(record_probe=Mock()),
            config={}, get_base_config=lambda: {},
            receiver_base_readback={'state': 'ok', 'mode_kind': 'base', 'revision': 4},
            receiver_base_readback_at=time.monotonic(),
        )
        for rc, acknowledged, expected in (
            (0, True, 'MQTT status acknowledged'),
            (4, False, 'rc=4'),
            (0, False, 'not acknowledged within 3s'),
        ):
            with self.subTest(rc=rc, acknowledged=acknowledged):
                info = SimpleNamespace(rc=rc, wait_for_publish=Mock(),
                                       is_published=lambda: acknowledged)
                client = SimpleNamespace(is_connected=lambda: True,
                                         publish=Mock(return_value=info))
                with self.assertLogs(level='INFO') as logs:
                    await scope['send_status'](agent, client)
                self.assertIn(expected, '\n'.join(logs.output))
                args, kwargs = client.publish.call_args
                self.assertEqual(args[0], 'pi/devices/test-device/status')
                self.assertEqual(json.loads(args[1])['status'], 'awaiting_license')
                system = json.loads(args[1])['system_info']
                self.assertEqual(system['memory']['percent'], 59)
                self.assertEqual(system['receiver_base_readback']['revision'], 4)
                self.assertEqual(kwargs, {'qos': 1, 'retain': True})
                if rc == 0:
                    info.wait_for_publish.assert_called_once_with(timeout=3.0)
                else:
                    info.wait_for_publish.assert_not_called()

    def _compile_agent_code(self, names, class_methods=()):
        source = Path(__file__).resolve().parents[1] / 'agent_universal.py'
        tree = ast.parse(source.read_text())
        nodes = [node for node in tree.body
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
        for node in tree.body:
            if not isinstance(node, ast.ClassDef):
                continue
            nodes.extend(method for method in node.body
                         if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef))
                         and method.name in class_methods)
        scope = {
            'AgentManager': object,
            'GNSSReader': object,
            'RTCMDatum': object,
            'mqtt': SimpleNamespace(Client=object),
        }
        exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), 'exec'), scope)
        return scope

    def test_mqtt_callbacks_subscribe_and_track_success_and_disconnect_codes(self):
        states, reconnects, scheduled = [], [], []

        async def send_status(agent, client):
            return None

        def schedule(coroutine, loop):
            coroutine.close()
            scheduled.append(loop)

        log = SimpleNamespace(info=Mock(), error=Mock(), warning=Mock())
        scope = self._compile_agent_code({'_mqtt_connect_callback', '_mqtt_on_disconnect'})
        scope.update(
            asyncio=SimpleNamespace(run_coroutine_threadsafe=schedule), logging=log,
            _set_transport_state=lambda channel, connected: states.append((channel, connected)),
            _telemetry_inc=lambda section, key: reconnects.append((section, key)), send_status=send_status,
        )
        loop = object()
        callback = scope['_mqtt_connect_callback'](loop, ['cmd/1', 'cmd/2'], 'control/ack')
        client = SimpleNamespace(subscribe=Mock(side_effect=[(0, 1), (0, 2), (0, 3)]))
        callback(client, {'agent': 'agent'}, None, 0)
        self.assertEqual(client.subscribe.call_args_list, [
            unittest.mock.call('cmd/1', qos=1), unittest.mock.call('cmd/2', qos=1),
            unittest.mock.call('control/ack', qos=1),
        ])
        self.assertEqual(scheduled, [loop])
        callback(client, {'agent': 'agent'}, None, 5)
        self.assertEqual(states, [('mqtt', True), ('mqtt', False)])
        self.assertEqual(reconnects, [('reconnect', 'mqtt')])

        disconnect = scope['_mqtt_on_disconnect']
        disconnect(client, None)
        disconnect(client, None, 0)
        disconnect(client, None, object(), 7, None)
        self.assertEqual(states[-3:], [('mqtt', False)] * 3)
        self.assertEqual(reconnects, [('reconnect', 'mqtt'), ('reconnect', 'mqtt')])
        log.warning.assert_called_once()

    def test_status_aggregator_combines_receiver_transport_and_savings_state(self):
        scope = self._compile_agent_code(set(), {'get_full_status', '_antenna_status', '_auto_base_datum_status'})
        scope.update(
            time=SimpleNamespace(time=lambda: 1000),
            LAST_RTCM_SATELLITES_TS=999,
            DATUM_LOCK=Lock(),
            AUTO_BASE_DATUM=SimpleNamespace(
                l0=math.pi / 2, k0=0.9999, rtcm1021_update=True,
                rtcm1023_update=False, rtcm1025_update=True,
            ),
            math=math,
            _snapshot_agent_telemetry=lambda: {'transport': {'mqtt': True}},
        )
        agent = SimpleNamespace(
            _resolve_reported_status=lambda: 'online',
            _build_base_status_payload=lambda status: {'status': status},
            _add_receiver_status=lambda status: 100,
            _nmea_health_status=lambda now: {'last_update': now},
            _add_ntrip_status=lambda status: status.update(ntrip={'connected': True}),
            control_plane_failover=SimpleNamespace(snapshot=lambda: {'active': False}),
            _serial_health_status=lambda: {'serial': 'healthy'},
            _update_savings_status=lambda: {'is_sleeping': False},
        )
        agent._antenna_status = MethodType(scope['_antenna_status'], agent)
        agent._auto_base_datum_status = MethodType(scope['_auto_base_datum_status'], agent)

        status = scope['get_full_status'](agent)

        self.assertEqual(status['status'], 'online')
        self.assertEqual(status['antenna_status'], {'state': 'OK', 'message': None})
        self.assertEqual(status['auto_base_datum'], {
            'rtcm1021_update': True, 'rtcm1023_update': False,
            'rtcm1025_update': True, 'l0_deg': 90, 'k0': 0.9999,
        })
        self.assertEqual(status['nmea_health'], {'last_update': 100})
        self.assertEqual(status['ntrip'], {'connected': True})
        self.assertEqual(status['transport'], {'mqtt': True})
        self.assertEqual(status['savings_stats'], {'is_sleeping': False})

    async def test_background_task_group_cleans_up_on_cancellation(self):
        scope = self._compile_agent_code({'_run_agent_background_tasks'})
        created = []

        def create_task(coroutine):
            coroutine.close()
            task = object()
            created.append(task)
            return task

        async def startup_auto_base(task):
            return None

        async def gather(*items):
            for item in items:
                if hasattr(item, 'close'):
                    item.close()
            raise asyncio.CancelledError

        cleanup = Mock()

        async def cleanup_agent(*args):
            cleanup(*args)

        scope.update(
            asyncio=SimpleNamespace(create_task=create_task, gather=gather, CancelledError=asyncio.CancelledError),
            logging=SimpleNamespace(info=Mock()),
            status_publisher_task=Mock(return_value=asyncio.sleep(0)),
            websocket_task=Mock(return_value=asyncio.sleep(0)),
            control_plane_watchdog_task=Mock(return_value=asyncio.sleep(0)),
            auto_base_state_machine=Mock(return_value=asyncio.sleep(0)),
            memory_guard_task=Mock(return_value=asyncio.sleep(0)),
            _run_startup_auto_base=startup_auto_base, _cleanup_agent_runtime=cleanup_agent,
        )
        agent, reader, client = object(), object(), object()
        with self.assertRaises(asyncio.CancelledError):
            await scope['_run_agent_background_tasks'](agent, reader, client)
        self.assertEqual(len(created), 5)
        cleanup.assert_called_once_with(agent, reader, client)

    def test_rtcm_control_logs_each_targeted_activation_and_standby(self):
        log = SimpleNamespace(info=Mock())
        scope = self._compile_agent_code({'_log_rtcm_stream_status'})
        scope['logging'] = log
        for active, server, address, mountpoint in (
            (True, 2, None, None), (True, None, 'caster', None),
            (True, None, None, 'BASE'), (True, None, None, None),
            (False, 2, None, None), (False, None, None, None),
        ):
            scope['_log_rtcm_stream_status'](active, server, address, mountpoint)
        self.assertEqual(log.info.call_count, 6)
        self.assertIn('server 2', log.info.call_args_list[0].args[0])
        self.assertIn('standby', log.info.call_args_list[-1].args[0])

    def test_nmea_publisher_only_counts_successful_forwarded_mqtt_messages(self):
        scope = self._compile_agent_code(set(), {'_publish_nmea_to_mqtt'})
        events, warnings = [], []
        scope.update(
            mqtt=SimpleNamespace(MQTT_ERR_SUCCESS=0),
            _telemetry_inc=lambda section, key: events.append((section, key)),
            logging=SimpleNamespace(warning=warnings.append),
        )
        publish = scope['_publish_nmea_to_mqtt']
        topic, data = 'pi/devices/S1/raw_data', b'$GPGGA'
        self.assertFalse(publish(SimpleNamespace(mqtt_client=None), topic, data, True))
        self.assertFalse(publish(SimpleNamespace(mqtt_client=SimpleNamespace(is_connected=lambda: False)), topic, data, True))
        self.assertFalse(publish(SimpleNamespace(mqtt_client=SimpleNamespace(is_connected=lambda: True)), topic, data, False))

        success_client = SimpleNamespace(is_connected=lambda: True, publish=Mock(return_value=SimpleNamespace(rc=0)))
        self.assertTrue(publish(SimpleNamespace(mqtt_client=success_client), topic, data, True))
        failure_client = SimpleNamespace(is_connected=lambda: True, publish=Mock(return_value=SimpleNamespace(rc=7)))
        self.assertFalse(publish(SimpleNamespace(mqtt_client=failure_client), topic, data, True))
        error_client = SimpleNamespace(is_connected=lambda: True, publish=Mock(side_effect=OSError('offline')))
        self.assertFalse(publish(SimpleNamespace(mqtt_client=error_client), topic, data, True))
        self.assertEqual(events, [
            ('queue', 'nmea_mqtt_published'), ('queue', 'nmea_mqtt_publish_failures'),
            ('queue', 'nmea_mqtt_publish_failures'),
        ])
        self.assertEqual(len(warnings), 2)

    def test_nmea_websocket_is_only_used_as_fallback_and_swallows_transport_errors(self):
        scope = self._compile_agent_code(set(), {'_forward_nmea_to_websocket'})
        events, schedule, debug = [], Mock(), Mock()
        connection = SimpleNamespace(send=Mock(return_value=object()))
        loop = SimpleNamespace(is_closed=Mock(return_value=False))
        scope.update(
            active_websocket_connection=connection,
            asyncio=SimpleNamespace(run_coroutine_threadsafe=schedule), json=json,
            _telemetry_inc=lambda section, key: events.append((section, key)),
            logging=SimpleNamespace(debug=debug),
        )
        forward = scope['_forward_nmea_to_websocket']
        publisher = SimpleNamespace(loop=loop)
        forward(publisher, b'$GPGGA', True, True)
        forward(publisher, b'$GPGGA', False, False)
        loop.is_closed.return_value = True
        forward(publisher, b'$GPGGA', False, True)
        loop.is_closed.return_value = False
        forward(SimpleNamespace(loop=None), b'$GPGGA', False, True)
        self.assertEqual(schedule.call_count, 0)

        forward(publisher, b'$GPGGA\xff', False, True)
        self.assertEqual(schedule.call_count, 1)
        self.assertEqual(schedule.call_args.args[1], loop)
        message = connection.send.call_args.args[0]
        self.assertEqual(json.loads(message), {'type': 'nmea_update', 'payload': '$GPGGA'})
        self.assertEqual(events, [('queue', 'nmea_ws_forwarded')])

        scope['asyncio'].run_coroutine_threadsafe = Mock(side_effect=RuntimeError('socket closed'))
        forward(publisher, b'$GPGGA', False, True)
        debug.assert_called_once()

    def test_rtcm_base_position_uses_configured_coordinates_and_ignores_unavailable_sources(self):
        scope = self._compile_agent_code(
            set(), {'_ensure_rtcm_base_position', '_rtcm_reference_coordinates'}
        )
        publisher = SimpleNamespace(
            serial_number='S1',
            decoder=SimpleNamespace(_base_positions={}, _llh2ecef=Mock(return_value=(1, 2, 3))),
            agent_manager=SimpleNamespace(get_base_config=lambda: {
                'coords': {'lat': 21, 'lon': 105, 'alt': 5},
            }),
        )
        for method in ('_ensure_rtcm_base_position', '_rtcm_reference_coordinates'):
            setattr(publisher, method, scope[method].__get__(publisher))

        publisher._ensure_rtcm_base_position(False)
        self.assertFalse(publisher.decoder._base_positions)
        publisher._ensure_rtcm_base_position(True)
        self.assertEqual(publisher.decoder._base_positions, {'S1': (1, 2, 3)})
        publisher.decoder._llh2ecef.assert_called_once_with(21, 105, 5)
        publisher._ensure_rtcm_base_position(True)
        publisher.agent_manager = None
        publisher.decoder._base_positions.clear()
        publisher._ensure_rtcm_base_position(True)
        self.assertFalse(publisher.decoder._base_positions)

    def test_target_stream_selection_and_application_respect_server_scope(self):
        scope = self._compile_agent_code(
            set(), {'_target_stream_server_ids', '_on_demand_stream_servers', '_apply_target_stream_servers'}
        )
        scope.update(
            _get_ntrip_server_ids=lambda services: [1, 2],
            _resolve_preferred_server_for_mountpoint=lambda services, mountpoint: 1 if mountpoint == 'BASE-A' else None,
            _get_server_stream_switches=lambda services, server_id: {
                1: {'enabled': True, 'on_demand': True},
                2: {'enabled': True, 'on_demand': False},
            }[server_id],
            _to_bool=bool,
            logging=SimpleNamespace(info=Mock()),
        )
        agent = SimpleNamespace(
            _normalize_mountpoint=lambda value: str(value).strip().upper() if value else None,
            _on_demand_stream_servers=Mock(return_value=[2]),
        )
        for method in ('_target_stream_server_ids', '_apply_target_stream_servers'):
            setattr(agent, method, scope[method].__get__(agent))

        self.assertEqual(agent._target_stream_server_ids({}, True, 'base-a', None), [1])
        self.assertEqual(agent._target_stream_server_ids({}, True, 'missing', None), [])
        self.assertEqual(agent._target_stream_server_ids({}, True, None, None), [])
        self.assertEqual(agent._target_stream_server_ids({}, False, None, None), [2])
        self.assertEqual(agent._target_stream_server_ids({}, True, 'BASE-A', 2), [2])
        self.assertEqual(agent._target_stream_server_ids({}, True, 'BASE-A', 3), [])

        services = {'mountpoint1': 'BASE-A', 'active_mountpoint': 'BASE-A'}
        agent._apply_target_stream_servers(services, [1, 2], False, None, 'BASE-A')
        self.assertFalse(services['server1_stream_active'])
        self.assertNotIn('server2_stream_active', services)
        self.assertNotIn('active_mountpoint', services)
        agent._apply_target_stream_servers(services, [2], True, 'BASE-B', None)
        self.assertTrue(services['server2_stream_active'])
        self.assertEqual(services['active_mountpoint'], 'BASE-B')

    def test_ubx_satellite_count_is_fresh_bounded_and_defensive(self):
        scope = self._compile_agent_code({'_apply_ubx_satellite_count'})
        scope.update(time=SimpleNamespace(time=lambda: 10.0), LAST_UBX_NUMSV=None, LAST_UBX_NUMSV_TS=0)
        parts = ['GPGGA'] * 8
        scope['_apply_ubx_satellite_count'](parts)
        self.assertEqual(parts[7], 'GPGGA')

        scope.update(LAST_UBX_NUMSV=120, LAST_UBX_NUMSV_TS=9.0)
        scope['_apply_ubx_satellite_count'](parts)
        self.assertEqual(parts[7], '99')
        scope.update(LAST_UBX_NUMSV=-5, LAST_UBX_NUMSV_TS=9.0)
        scope['_apply_ubx_satellite_count'](parts)
        self.assertEqual(parts[7], '0')
        scope.update(LAST_UBX_NUMSV=6, LAST_UBX_NUMSV_TS=1.0)
        scope['_apply_ubx_satellite_count'](parts)
        self.assertEqual(parts[7], '0')
        scope.update(LAST_UBX_NUMSV=6, LAST_UBX_NUMSV_TS=9.0)
        scope['_apply_ubx_satellite_count'](())

    def test_vn2000_transformation_applies_configured_datum_and_local_shifts(self):
        scope = self._compile_agent_code({'_transform_itrf_to_vn2000_neh_and_llh'})
        scope.update(
            math=__import__('math'), RTCMDatum=object,
            _llh_rad_to_ecef=lambda *args: (1.0, 2.0, 3.0),
            _ecef_to_llh_rad=lambda *args: (0.1, 0.2, 30.0),
            _blh_to_xyh=lambda *args: (100.0, 200.0, 300.0),
            _xy_to_blh=lambda *args: (0.3, 0.4, 301.0),
            _vn2000_blh_to_local_wgs84_llh=lambda *args: (0.5, 0.6, 302.0),
        )
        datum = SimpleNamespace(a=6378137.0, b=6356752.0)
        datum = SimpleNamespace(
            elip=datum, rx=1.0, ry=2.0, rz=3.0, kt=1.0, dx=4.0, dy=5.0, dz=6.0,
            res_update=True, res_b=0.01, res_l=0.02, res_h=1.0,
            l0=0.1, k0=0.9999, shift_cors=True, res_n=7.0, res_e=8.0, res_hs=9.0,
        )
        result = scope['_transform_itrf_to_vn2000_neh_and_llh'](21.0, 105.0, 10.0, datum)
        self.assertEqual(result[:3], (107.0, 208.0, 309.0))
        self.assertEqual(result[3:5], (__import__('math').degrees(0.5), __import__('math').degrees(0.6)))
        self.assertEqual(result[5], 302.0)

        datum.res_update = False
        datum.shift_cors = False
        unshifted = scope['_transform_itrf_to_vn2000_neh_and_llh'](21.0, 105.0, 10.0, datum)
        self.assertEqual(unshifted[:3], (100.0, 200.0, 300.0))

    def test_on_demand_stream_selection_respects_enabled_state_and_mountpoint(self):
        scope = self._compile_agent_code(set(), {'_on_demand_stream_servers'})
        switches = {
            1: {'enabled': True, 'on_demand': True},
            2: {'enabled': True, 'on_demand': True},
            3: {'enabled': False, 'on_demand': True},
            4: {'enabled': True, 'on_demand': False},
        }
        scope['_get_ntrip_server_ids'] = lambda services: [1, 2, 3, 4]
        scope['_get_server_stream_switches'] = lambda services, server_id: switches[server_id]
        agent = SimpleNamespace(_normalize_mountpoint=lambda value: str(value).strip().upper() if value else None)
        services = {'active_mountpoint': 'base-a', 'mountpoint1': 'base-a', 'mountpoint2': 'base-b',
                    'mountpoint3': 'base-a', 'mountpoint4': 'base-a'}
        choose = scope['_on_demand_stream_servers']
        self.assertEqual(choose(agent, services, 'BASE-B'), [2])
        self.assertEqual(choose(agent, services, None), [1])
        self.assertEqual(choose(agent, services, 'MISSING'), [])

    async def test_websocket_worker_retries_expected_failures_and_propagates_cancellation(self):
        class WebSocketFailure(Exception):
            pass

        scope = self._compile_agent_code({'websocket_task'})
        resets, telemetry, warnings, failures = [], [], [], []

        async def stop_after_failures(*args):
            outcome = outcomes.pop(0)
            if isinstance(outcome, BaseException):
                raise outcome

        outcomes = [asyncio.TimeoutError(), WebSocketFailure(), RuntimeError('offline'), asyncio.CancelledError()]
        async def reset():
            resets.append(True)
        async def auth(*args):
            return 'token'
        scope.update(
            asyncio=asyncio,
            AgentManager=object, GNSSReader=object, mqtt=SimpleNamespace(Client=object),
            websockets=SimpleNamespace(exceptions=SimpleNamespace(WebSocketException=WebSocketFailure)),
            _pending_websocket_token=AsyncMock(return_value=''),
            _websocket_auth_token=auth, _websocket_urls=lambda token: ('safe', 'ws'),
            _run_secondary_websocket=stop_after_failures, _reset_websocket_connection=reset,
            _telemetry_inc=lambda section, key: telemetry.append((section, key)),
            _log_websocket_failure=lambda error, client: failures.append(type(error).__name__),
            logging=SimpleNamespace(info=Mock(), warning=lambda *args: warnings.append(args)),
        )
        with self.assertRaises(asyncio.CancelledError):
            await scope['websocket_task'](object(), None, object())
        self.assertEqual(resets, [True] * 4)
        self.assertEqual(telemetry, [('reconnect', 'websocket')] * 2)
        self.assertEqual(len(warnings), 2)
        self.assertEqual(failures, ['RuntimeError'])


if __name__ == '__main__':
    unittest.main()
