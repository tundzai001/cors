"""Check ellipsoidal base height on each wire path without connecting a receiver."""
import ast
import asyncio
import importlib.util
import logging
from pathlib import Path
import re
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from agent_test_support import load_agent

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('height_command_builder', ROOT / 'cors_dashboard/backend/app/command_builder.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def relay_scope():
    names = {'_first_value', '_as_float', '_as_int', '_extract_remote_payload',
             'build_lte_unicore_commands', '_mqtt_source_persistable_config', 'normalize_lte_gnss_options'}
    scope = {'re': re, 'logging': logging}
    return load_agent(names, scope, ROOT / 'geodetic/geotek_daithanh_aitogy.py')


class BaseHeightTests(unittest.TestCase):
    def test_rtcm_port_rejects_receiver_command_injection(self):
        make = relay_scope()['build_lte_unicore_commands']
        for port in ('com2\r\nFRESET', 'com17', 'usb;FRESET'):
            with self.subTest(port=port), self.assertRaises(ValueError):
                make(None, {'rtcm_port': port})
        self.assertTrue(make(None, {'rtcm_port': 'com2'}))

    def test_lte_keeps_fixed_coordinate_strings_on_wire_and_after_restart(self):
        coords = {'lat': '20.1234567890', 'lon': '106.9876543210', 'alt': '-30.1234567890'}
        expected = b'mode base 20.1234567890 106.9876543210 -30.1234567890\r\n'
        make = relay_scope()['build_lte_unicore_commands']
        payload = {'method': 'FIXED_LLA', 'params': {'coords': coords}}
        self.assertIn(expected, make(payload, {}))
        self.assertIn(expected, make(None, {'setup_method': 'FIXED_LLA', **coords}))
        for bad in ('NaN', '20\r\nreboot', '91'):
            with self.assertRaises(ValueError):
                make({'method': 'FIXED_LLA', 'params': {'coords': {**coords, 'lat': bad}}}, {})

    def assert_ellipsoid(self, commands):
        commands = [c.lower() for c in commands]
        undulation = commands.index(b'config undulation 0.0\r\n')
        fixed = next(i for i, c in enumerate(commands) if c.startswith(b'mode base ') and not c.startswith(b'mode base time'))
        self.assertLess(undulation, fixed)
        self.assertEqual(float(commands[fixed].split()[-1]), 30)
        # Model a receiver with a nonzero initial geoid separation. Only the
        # explicit undulation command makes its internal ellipsoidal height 30.
        separation = -25
        for command in commands:
            if command.startswith(b'config undulation '):
                separation = float(command.split()[-1])
            if command.startswith(b'mode base ') and not command.startswith(b'mode base time'):
                self.assertEqual(float(command.split()[-1]) + separation, 30)

    def test_backend_fixed_and_lte_legacy_and_ellipsoid(self):
        for make in [lambda ref: builder.build_base_fixed_lla_command('Unicorecomm', 20, 106, 30, .01, altitude_reference=ref),
                     lambda ref: builder.build_lte_unicore_config('FIXED_LLA', lat=20, lon=106, alt=30, altitude_reference=ref)]:
            self.assertEqual(make(None), make('LEGACY'))
            self.assertFalse(any(b'undulation' in c.lower() for c in make(None)))
            self.assert_ellipsoid(make('ELLIPSOID'))
            with self.assertRaises(ValueError):
                make('ORTHOMETRIC')
        packet = builder.build_base_fixed_lla_command('Ublox', 20, 106, 30, .01, altitude_reference='ELLIPSOID')[0]
        self.assertEqual(packet[8:10], b'\x02\x01')
        self.assertEqual(int.from_bytes(packet[18:22], 'little', signed=True) * .01 + int.from_bytes(packet[24:25], 'little', signed=True) * .0001, 30)

    def test_relay_preserves_reference_through_restart_and_legacy_payloads(self):
        scope = relay_scope()
        make = scope['build_lte_unicore_commands']
        runtime = {'setup_method': 'FIXED_LLA', 'lat': 20, 'lon': 106, 'alt': 30, 'altitude_reference': 'ELLIPSOID'}
        self.assert_ellipsoid(make(None, runtime))
        payload = {'method': 'FIXED_LLA', 'params': {'coords': {'lat': 20, 'lon': 106, 'alt': 30}, 'altitude_reference': 'ELLIPSOID'}}
        self.assert_ellipsoid(make({'payload': payload}, {}))
        self.assertEqual(scope['_mqtt_source_persistable_config'](runtime)['altitude_reference'], 'ELLIPSOID')
        del payload['params']['altitude_reference']
        self.assertFalse(any(b'undulation' in c.lower() for c in make(payload, runtime)))
        self.assertFalse(any(b'undulation' in c.lower() for c in make({'method': 'SURVEY_IN'}, runtime)))

    def test_auto_agents_set_undulation_before_fixed_position(self):
        for filename in ['agent_universal.py', 'agent_test.py']:
            with self.subTest(agent=filename):
                node = next(n for n in ast.parse((ROOT / 'geodetic' / filename).read_text()).body
                            if isinstance(n, ast.AsyncFunctionDef) and n.name == '_apply_base_mode_to_chip')
                receiver = Mock()
                receiver.__enter__ = Mock(return_value=receiver)
                receiver.__exit__ = Mock(return_value=False)
                async def no_wait(_):
                    pass
                scope = {'Decimal': __import__('decimal').Decimal, 'ROUND_DOWN': __import__('decimal').ROUND_DOWN, 'GNSSReader': object, 'DEFAULT_BAUDRATE': 115200, 'logging': logging,
                         'asyncio': SimpleNamespace(sleep=no_wait), 'serial_port_lock': threading.Lock(),
                         'serial': SimpleNamespace(Serial=Mock(return_value=receiver)),
                         '_runtime_serial_baud': lambda **kw: 115200}
                exec(compile(ast.Module(body=[node], type_ignores=[]), filename, 'exec'), scope)
                asyncio.run(scope[node.name]('Unicorecomm', 'TEST', 20, 106, 30, None))
                self.assert_ellipsoid([call.args[0] for call in receiver.write.call_args_list])
                if filename == 'agent_universal.py':
                    receiver.write.reset_mock()
                    asyncio.run(scope[node.name]('Unicorecomm', 'TEST', -21.084990131093591, 105.78665745895107, 30, None))
                    self.assertIn(b'MODE BASE -21.0849901310 105.7866574589 30.0\r\n',
                                  [call.args[0] for call in receiver.write.call_args_list])


class LteOutputProfileTests(unittest.TestCase):
    def test_modes_and_msm_levels_match_backend_and_clear_previous_logs(self):
        make = relay_scope()['build_lte_unicore_commands']
        for mode in ('rtcm_only', 'diagnostics_rtcm'):
            for level in (4, 7, 'both'):
                with self.subTest(mode=mode, level=level):
                    options = {'output_mode': mode, 'msm_level': level}
                    payload = {'method': 'FIXED_LLA', 'params': {
                        'coords': {'lat': 20, 'lon': 106, 'alt': 30}, 'gnss_options': options}}
                    relay = make(payload, {})
                    backend = builder.build_lte_unicore_config(
                        'FIXED_LLA', lat=20, lon=106, alt=30, gnss_options=options)
                    def outputs(commands):
                        return {c for c in commands if re.match(rb'(?:rtcm\d+|(?:gp|gl|ga|bd)\w+) ', c)}
                    self.assertEqual(outputs(relay), outputs(backend))
                    for commands in (relay, backend):
                        self.assertEqual(b'gpgga com2 1\r\n' in commands, mode == 'diagnostics_rtcm')
                        self.assertEqual(b'rtcm1074 com2 1\r\n' in commands, level in (4, 'both'))
                        self.assertEqual(b'rtcm1077 com2 1\r\n' in commands, level in (7, 'both'))
                        first_output = min(commands.index(c) for c in outputs(commands))
                        self.assertLess(commands.index(b'unlogall\r\n'), first_output)
                        self.assertEqual(commands[-1], b'saveconfig\r\n')

    def test_saved_profile_and_constellations_survive_restart(self):
        scope = relay_scope()
        options = {'output_mode': 'diagnostics_rtcm', 'msm_level': 7,
                   'constellations': {'gps': False, 'bds': False, 'qzss': False}}
        runtime = {'setup_method': 'FIXED_LLA', 'lat': 20, 'lon': 106, 'alt': 30,
                   'rtcm_port': 'com2', 'gnss_options': options}
        self.assertEqual(scope['_mqtt_source_persistable_config'](runtime)['gnss_options'], options)
        commands = scope['build_lte_unicore_commands'](None, runtime)
        self.assertIn(b'rtcm1087 com2 1\r\n', commands)
        self.assertIn(b'glgga com2 1\r\n', commands)
        for prefix in (b'rtcm107', b'rtcm112', b'rtcm111', b'gpg', b'bdg'):
            self.assertFalse(any(c.startswith(prefix) for c in commands))
        commands = scope['build_lte_unicore_commands'](
            {'params': {'gnss_options': {'output_mode': 'rtcm_only', 'msm_level': 4}}}, runtime)
        self.assertIn(b'rtcm1074 com2 1\r\n', commands)
        self.assertNotIn(b'rtcm1087 com2 1\r\n', commands)
        runtime['nmea_port'] = 'com3'
        commands = scope['build_lte_unicore_commands'](None, runtime)
        self.assertIn(b'glgga com3 1\r\n', commands)
        self.assertIn(b'rtcm1087 com2 1\r\n', commands)
        runtime['nmea_port'] = 'com3\r\nreboot'
        with self.assertRaises(ValueError):
            scope['build_lte_unicore_commands'](None, runtime)

    def test_no_profile_preserves_legacy_and_invalid_profile_is_rejected(self):
        scope = relay_scope()
        options = scope['normalize_lte_gnss_options']()
        self.assertEqual(options['output_mode'], 'rtcm_only')
        self.assertEqual(options['msm_level'], 'both')
        for options in ({'output_mode': 'invalid'}, {'msm_level': 8}):
            with self.assertRaises(ValueError):
                scope['build_lte_unicore_commands']({'params': {'gnss_options': options}}, {})


if __name__ == '__main__':
    unittest.main()
