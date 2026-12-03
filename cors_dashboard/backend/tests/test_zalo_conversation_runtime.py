"""Regression tests for persisted Zalo conversations and notification setup."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app import auth, models, zalo_assistant, zalo_bot_service
from app.zalo_bot import conversation


def make_update(text=""):
    message = SimpleNamespace(
        chat_id="42", from_user=SimpleNamespace(id="7"), text=text,
        reply_text=AsyncMock(), reply_action=AsyncMock(),
    )
    return SimpleNamespace(message=message)


class ConversationPrivacyTests(unittest.IsolatedAsyncioTestCase):
    async def test_repository_can_load_binding_user_for_onboarding_scope(self):
        user = SimpleNamespace(id=7, station_scope_mode="selected", allowed_bases=["S1"])
        db = SimpleNamespace(get=AsyncMock(return_value=user))

        @asynccontextmanager
        async def scope():
            yield db

        with patch("app.zalo_assistant.auth_session_scope", scope):
            self.assertIs(await zalo_assistant.zalo_repository.get_user(7), user)
        db.get.assert_awaited_once_with(zalo_assistant.models.User, 7)

    async def test_sensitive_flow_detection_and_payload_redaction(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update("private-value")
        key = service._conversation_key(update)
        chat_id = service._get_chat_id(update)
        sender_id = service._get_sender_id(update)
        self.assertEqual(key, f"{chat_id}:{sender_id}")
        service._conversation_states[key] = {"flow": "rover_create", "step": "password", "data": {}}
        self.assertTrue(service._is_sensitive_conversation_input(chat_id, sender_id))
        service._conversation_states[key] = {"flow": "config_set", "step": "value", "data": {"current_field": "Password2"}}
        self.assertTrue(service._is_sensitive_conversation_input(chat_id, sender_id))
        service._conversation_states[key] = {"flow": "config_set", "step": "value", "data": {"current_field": "mountpoint1"}}
        self.assertFalse(service._is_sensitive_conversation_input(chat_id, sender_id))

        payload = {"result": {"message": {"text": "secret"}, "edited_message": {"text": "edited secret"}}}
        redacted = service._redact_payload_message(payload)
        self.assertEqual(redacted["result"]["message"]["text"], "<redacted>")
        self.assertEqual(redacted["result"]["edited_message"]["text"], "<redacted>")
        self.assertEqual(payload["result"]["message"]["text"], "secret")
        self.assertEqual(service._redact_payload_message(["no message"]), ["no message"])

    async def test_workflow_hydration_replaces_or_clears_local_state(self):
        service = zalo_bot_service.ZaloBotService("tb")
        persisted = {"flow": "coord", "step": "lat", "data": {}}
        with patch.object(conversation.zalo_repository, "load_workflow", AsyncMock(return_value=persisted)) as load:
            self.assertIs(await service._hydrate_conversation_state("tb:42", "7"), persisted)
        load.assert_awaited_once_with("tb:42", "7")
        self.assertEqual(service._conversation_states["tb:42:7"], persisted)

        with patch.object(conversation.zalo_repository, "load_workflow", AsyncMock(return_value=None)):
            self.assertIsNone(await service._hydrate_conversation_state("tb:42", "7"))
        self.assertNotIn("tb:42:7", service._conversation_states)
        self.assertIsNone(await service._hydrate_conversation_state("unknown", "7"))

    async def test_message_handler_persists_active_state_and_deletes_completed_state(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update("answer")
        key = service._conversation_key(update)

        async def keep_state(_update, _context):
            service._conversation_states[key] = {"flow": "coord", "step": "lat", "data": {"station": "S1"}, "expires_at": time.time() + 300}

        with patch.object(service, "_hydrate_conversation_state", AsyncMock()), \
             patch.object(service, "_conversation_message_impl", AsyncMock(side_effect=keep_state)), \
             patch.object(conversation.zalo_repository, "save_workflow", AsyncMock()) as save:
            await service._conversation_message(update, None)
        save.assert_awaited_once()
        self.assertEqual(save.await_args.args[:5], ("tb:42", "7", "coord", "lat", {"station": "S1"}))
        self.assertGreaterEqual(save.await_args.args[5], 60)

        service._conversation_states.pop(key)
        with patch.object(service, "_hydrate_conversation_state", AsyncMock()), \
             patch.object(service, "_conversation_message_impl", AsyncMock()), \
             patch.object(conversation.zalo_repository, "delete_workflow", AsyncMock()) as delete:
            await service._conversation_message(update, None)
        delete.assert_awaited_once_with("tb:42", "7")

    async def test_conversation_prefix_and_natural_language_dispatch(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update("@Bot xem cấu hình station HN01")
        service._chat_mention_prefixes[service._get_chat_id(update)] = "@Bot"
        self.assertEqual(service._clean_conversation_answer(update, update.message.text), "xem cấu hình station HN01")
        self.assertEqual(service._detect_natural_language_intent("xem cấu hình station HN01"), ("config", ["hn01"]))
        self.assertEqual(service._detect_natural_language_intent("xem cấu hình rover R1"), ("rover", ["r1"]))

        status_handler = AsyncMock()
        service._status_cmd = status_handler
        with patch("app.zalo_bot.conversation._is_cors_status_question", return_value=False), \
             patch.object(service, "_is_cors_followup", return_value=False):
            self.assertTrue(await service._try_dispatch_intent(update, "status"))
            self.assertFalse(await service._try_dispatch_intent(update, "some unrelated sentence"))
        status_handler.assert_awaited_once()

    async def test_wizard_requires_permission_and_saves_authorized_workflow(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        permission = AsyncMock(return_value=False)
        service._require_admin_operator = permission
        with patch.object(conversation.zalo_repository, "save_workflow", AsyncMock()) as save:
            await service._start_wizard(update, "config_set", "station", "Prompt", {"safe": True})
        self.assertEqual(permission.await_args.args[1], auth.Permission.EDIT_SERVICE_CONFIG)
        save.assert_not_awaited()
        update.message.reply_text.assert_not_awaited()

        service._require_admin_operator = AsyncMock(return_value=True)

        def discard_task(coro):
            coro.close()

        with patch("app.zalo_bot.conversation.schedule_background", side_effect=discard_task), \
             patch.object(conversation.zalo_repository, "save_workflow", AsyncMock()) as save:
            await service._start_wizard(update, "station_read", "station", "Prompt", {"serial": "S1"})
        self.assertEqual(service._conversation_states["tb:42:7"]["flow"], "station_read")
        save.assert_awaited_once_with("tb:42", "7", "station_read", "station", {"serial": "S1"}, 600)
        self.assertIn("/cancel", update.message.reply_text.await_args.args[0])


class NotificationWizardTests(unittest.IsolatedAsyncioTestCase):
    async def test_onboarding_locks_group_scope_and_reports_public_default(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        binding = SimpleNamespace(user_id=7, station_scope_mode="selected", allowed_bases=["S1"])
        save = AsyncMock()

        def discard_task(coro):
            coro.close()

        with patch.object(conversation.zalo_repository, "get_binding", AsyncMock(return_value=binding)), \
             patch.object(conversation.zalo_repository, "get_user", AsyncMock(return_value=None)), \
             patch.object(conversation.zalo_repository, "save_workflow", save), \
             patch("app.zalo_bot.conversation.schedule_background", side_effect=discard_task):
            await service._start_notification_onboarding(update, 9, "group_public")
        state = service._conversation_states["tb:42:7"]
        self.assertTrue(state["data"]["scope_locked"])
        self.assertEqual(state["data"]["scopes"], {"mode": "selected", "values": ["S1"]})
        self.assertIn("PUBLIC", update.message.reply_text.await_args.args[0])
        save.assert_awaited_once()

    async def test_notification_severity_scope_and_quiet_parsers(self):
        service = zalo_bot_service.ZaloBotService("tb")
        self.assertEqual(service._parse_notification_severity("1"), (True, "critical"))
        self.assertEqual(service._parse_notification_severity("warning"), (True, "warning"))
        self.assertEqual(service._parse_notification_severity("tắt"), (False, "critical"))
        self.assertIsNone(service._parse_notification_severity("invalid"))
        self.assertEqual(service._parse_quiet_hours("đêm"), (True, "22:00", "07:00"))
        self.assertEqual(service._parse_quiet_hours("22:30 – 06:45"), (True, "22:30", "06:45"))
        self.assertFalse(service._parse_quiet_hours("25:90-99:00")[0])

        update = make_update()
        state = {"step": "scope", "data": {"enabled": True}}
        await service._handle_notification_scope(update, state, "2")
        self.assertEqual(state["step"], "scope_values")
        await service._handle_notification_scope_values(update, state, " ; ")
        self.assertEqual(state["step"], "scope_values")
        await service._handle_notification_scope_values(update, state, "S1;rover01")
        self.assertEqual(state["data"]["scopes"], {"mode": "selected", "values": ["S1", "rover01"]})
        self.assertEqual(state["step"], "quiet")

    async def test_quiet_hours_must_validate_before_persisting_preferences(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        key = "tb:42:7"
        state = {"step": "quiet", "data": {"binding_id": 5, "enabled": True, "min_severity": "warning", "scopes": {"mode": "selected", "values": ["S1"]}}}
        service._conversation_states[key] = state
        preference = AsyncMock()
        complete = AsyncMock()
        with patch.object(conversation.zalo_repository, "set_notification_preference", preference), \
             patch.object(conversation.zalo_repository, "complete_onboarding", complete):
            await service._handle_notification_quiet(update, key, state, "invalid")
            preference.assert_not_awaited()
            await service._handle_notification_quiet(update, key, state, "22:00-07:00")
        preference.assert_awaited_once_with(
            5, enabled=True, min_severity="warning", scopes={"mode": "selected", "values": ["S1"]},
            quiet_start="22:00", quiet_end="07:00", timezone="Asia/Saigon", critical_override=True,
        )
        complete.assert_awaited_once_with(5)
        self.assertNotIn(key, service._conversation_states)
        self.assertIn("22:00-07:00", update.message.reply_text.await_args.args[0])

    async def test_notification_router_severity_disable_and_locked_scope(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        key = "tb:42:7"
        state = {"step": "severity", "data": {"binding_id": 5}}
        self.assertIsNone(await service._handle_notification_setup(update, key, state, "invalid"))
        self.assertIn("Chọn 1, 2 hoặc 3", update.message.reply_text.await_args.args[0])

        await service._handle_notification_setup(update, key, state, "2")
        self.assertEqual(state["step"], "scope")
        self.assertEqual(state["data"]["min_severity"], "warning")

        locked = {"step": "severity", "data": {"binding_id": 5, "scope_locked": True,
            "binding_type": "group_public", "scopes": {"mode": "selected", "values": ["S1", "S2"]}}}
        await service._handle_notification_setup(update, key, locked, "1")
        self.assertEqual(locked["step"], "quiet")
        self.assertIn("group", update.message.reply_text.await_args.args[0])
        self.assertIn("2 trạm admin", update.message.reply_text.await_args.args[0])

        disabled = {"step": "severity", "data": {"binding_id": 5, "scope_locked": True,
            "scopes": {"mode": "selected", "values": ["S1", "S2"]}}}
        service._conversation_states[key] = disabled
        with patch.object(conversation.zalo_repository, "set_notification_preference", AsyncMock()) as save, \
             patch.object(conversation.zalo_repository, "complete_onboarding", AsyncMock()) as complete:
            await service._handle_notification_setup(update, key, disabled, "3")
        save.assert_awaited_once_with(5, enabled=False, min_severity="critical",
            scopes={"mode": "selected", "values": ["S1", "S2"]}, quiet_start=None, quiet_end=None,
            timezone="Asia/Saigon", critical_override=True)
        complete.assert_awaited_once_with(5)
        self.assertNotIn(key, service._conversation_states)
        self.assertFalse(await service._handle_notification_setup(update, key, {"step": "unknown", "data": {}}, "1"))

    async def test_editor_boolean_mountpoint_and_value_handlers_validate_pending_changes(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        state = {"step": "boolean_value", "data": {"current": {"stream_on_demand": False},
            "changes": {}, "current_field": "stream_on_demand"}}
        await service._handle_config_editor(update, "k", {"flow": "config_set", **state}, "maybe")
        self.assertIn("Chọn 1", update.message.reply_text.await_args.args[0])
        await service._handle_editor_boolean_value(update, state, "1", "config_set", "stream_on_demand")
        self.assertIs(state["data"]["changes"]["stream_on_demand"], True)
        await service._handle_editor_boolean_value(update, state, "0", "config_set", "stream_on_demand")
        self.assertEqual(state["step"], "field")

        data = {"current": {"mountpoints": "BASE"}, "changes": {},
            "available_mountpoints": ["base", "NEW"]}
        state = {"step": "mountpoint_action", "data": data}
        await service._handle_editor_mountpoint_action(update, state, "1", "config_set", "BASE")
        self.assertEqual(data["selection_options"], ["NEW"])
        await service._handle_editor_mountpoint_selection(update, state, " ; ", "config_set", "BASE")
        self.assertEqual(state["step"], "mountpoint_add")
        await service._handle_editor_mountpoint_selection(update, state, "1 99", "config_set", "BASE")
        self.assertEqual(data["changes"]["mountpoints"], "BASE;NEW")

        state["step"] = "mountpoint_action"
        await service._handle_editor_mountpoint_action(update, state, "2", "config_set", "BASE;NEW")
        self.assertEqual(data["selection_options"], ["BASE", "NEW"])
        await service._handle_editor_mountpoint_selection(update, state, "1", "config_set", "BASE;NEW")
        self.assertEqual(data["changes"]["mountpoints"], "NEW")
        self.assertNotIn("selection_options", data)

        await service._handle_editor_mountpoint_action(update, state, "3", "config_set", "NEW")
        await service._handle_editor_mountpoint_replace(update, state, " ; ", "config_set")
        self.assertIn("Danh sách không hợp lệ", update.message.reply_text.await_args.args[0])
        await service._handle_editor_mountpoint_replace(update, state, "A;B;A", "config_set")
        self.assertEqual(data["changes"]["mountpoints"], "A;B")
        await service._handle_editor_mountpoint_action(update, state, "4", "config_set", "A;B")
        self.assertEqual(data["changes"]["mountpoints"], "")
        await service._handle_editor_mountpoint_action(update, state, "2", "config_set", "")
        self.assertIn("đang trống", update.message.reply_text.await_args.args[0])

        await service._handle_editor_value(update, state, "giữ", "config_set", "serverhost1")
        self.assertNotIn("serverhost1", data["changes"])
        await service._handle_editor_value(update, state, "caster.example", "config_set", "serverhost1")
        self.assertEqual(data["changes"]["serverhost1"], "caster.example")

    async def test_coordinate_flow_validates_every_step_before_queueing(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        key = "tb:42:7"
        state = {"step": "station", "data": {}}
        queue = AsyncMock()
        service._queue_admin_action = queue

        self.assertTrue(await service._handle_coordinate_flow(update, key, state, "S1"))
        self.assertEqual(state["step"], "lat")
        await service._handle_coordinate_flow(update, key, state, "north")
        await service._handle_coordinate_flow(update, key, state, "91")
        self.assertEqual(state["step"], "lat")
        await service._handle_coordinate_flow(update, key, state, "21,5")
        self.assertEqual(state["step"], "lon")
        await service._handle_coordinate_flow(update, key, state, "181")
        self.assertEqual(state["step"], "lon")
        await service._handle_coordinate_flow(update, key, state, "105.25")
        await service._handle_coordinate_flow(update, key, state, "12")
        self.assertEqual(state["step"], "accuracy")
        await service._handle_coordinate_flow(update, key, state, "0.01")
        queue.assert_awaited_once()
        self.assertEqual(queue.await_args.args[1:3], ("coord_set", {
            "station": "S1", "lat": 21.5, "lon": 105.25, "alt": 12.0, "accuracy": 0.01,
        }))
        self.assertNotIn(key, service._conversation_states)
        self.assertFalse(await service._handle_coordinate_flow(update, key, {"step": "unknown", "data": {}}, "x"))

    async def test_rover_and_station_wizards_validate_then_queue_requested_actions(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update()
        key = "tb:42:7"
        queue = AsyncMock()
        service._queue_admin_action = queue

        create = {"step": "station", "data": {}}
        for step, answer, next_step in (
            ("station", "S1", "username"), ("username", "rover1", "password"),
            ("password", "synthetic-password", "expiry_days"),
        ):
            create["step"] = step
            self.assertTrue(await service._handle_rover_create(update, key, create, answer))
            self.assertEqual(create["step"], next_step)
        await service._handle_rover_create(update, key, create, "0")
        await service._handle_rover_create(update, key, create, "3651")
        self.assertEqual(create["step"], "expiry_days")
        await service._handle_rover_create(update, key, create, "365")
        await service._handle_rover_create(update, key, create, "mặc định")
        self.assertEqual(queue.await_args.args[1:3], ("rover_create", {
            "station": "S1", "username": "rover1", "password": "synthetic-password",
            "expiry_days": 365, "mountpoint": None,
        }))

        renew = {"step": "username", "data": {}}
        await service._handle_rover_renew(update, key, renew, "rover1")
        await service._handle_rover_renew(update, key, renew, "0")
        await service._handle_rover_renew(update, key, renew, "30")
        self.assertEqual(queue.await_args.args[1:3], ("rover_renew", {"username": "rover1", "expiry_days": 30}))

        block = {"step": "username", "data": {}}
        await service._handle_rover_block(update, key, block, "rover1")
        await service._handle_rover_block(update, key, block, "abuse")
        self.assertEqual(queue.await_args.args[1:3], ("rover_block", {"username": "rover1", "reason": "abuse"}))

        delete = {"flow": "station_delete", "data": {}}
        await service._handle_station_power_or_delete(update, key, delete, "S1")
        self.assertEqual(queue.await_args.args[1:3], ("station_delete", {"station": "S1"}))
        power = {"flow": "station_power", "data": {"action": "station_power_off", "label": "Tắt nguồn"}}
        await service._handle_station_power_or_delete(update, key, power, "S2")
        self.assertEqual(queue.await_args.args[1:3], ("station_power_off", {"station": "S2"}))

    async def test_object_context_and_message_router_clear_cancelled_or_invalid_workflows(self):
        service = zalo_bot_service.ZaloBotService("tb")
        update = make_update("answer")
        key = "tb:42:7"
        service._conversation_states[key] = {"flow": "object_context", "step": "choice",
                                             "data": {"type": "station", "target": "S1"}}
        service._configset_cmd = AsyncMock()
        self.assertTrue(await service._handle_object_context(update, key, service._conversation_states[key], "1"))
        service._configset_cmd.assert_awaited_once()
        self.assertNotIn(key, service._conversation_states)

        service._parse_key_values = Mock(return_value={"port": "2101"})
        service._configset_cmd.reset_mock()
        result = await service._handle_object_context(
            update, key, {"data": {"type": "station", "target": "S1"}}, "port 2101"
        )
        self.assertIsNone(result)
        service._configset_cmd.assert_awaited_once()

        service._parse_key_values = Mock(side_effect=ValueError("not an assignment"))
        service._try_dispatch_intent = AsyncMock(return_value=False)
        service._resolve_principal = AsyncMock(return_value=SimpleNamespace(is_linked=False))
        await service._handle_object_context(update, key, {"data": {"type": "station", "target": "S1"}}, "hello")
        self.assertIn("chưa liên kết", update.message.reply_text.await_args.args[0])

        expired = {"flow": "coord", "step": "lat", "data": {}, "expires_at": 0}
        service._conversation_states[key] = expired
        await service._conversation_message_impl(update, None)
        self.assertNotIn(key, service._conversation_states)
        self.assertIn("đã hết hạn", update.message.reply_text.await_args.args[0])

        service._conversation_states[key] = {"flow": "coord", "step": "lat", "data": {}, "expires_at": time.time() + 60}
        service._require_admin_operator = AsyncMock(return_value=False)
        await service._conversation_message_impl(update, None)
        self.assertNotIn(key, service._conversation_states)

        service._conversation_states[key] = {"flow": "coord", "step": "lat", "data": {}, "expires_at": time.time() + 60}
        service._require_admin_operator = AsyncMock(return_value=True)
        update.message.text = ""
        await service._conversation_message_impl(update, None)
        self.assertIn("chưa nhận được", update.message.reply_text.await_args.args[0])
        update.message.text = "hủy"
        await service._conversation_message_impl(update, None)
        self.assertNotIn(key, service._conversation_states)
        self.assertIn("Đã hủy", update.message.reply_text.await_args.args[0])


class ZaloRepositoryLinkWorkflowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:")
        for model in (models.User, models.ZaloLinkCode, models.ZaloChatBinding, models.ZaloNotificationPreference):
            model.__table__.create(self.engine)
        self.store = Session(self.engine, expire_on_commit=False)
        self.store.add(models.User(
            id=1, username="admin", role=auth.Role.ADMIN, hashed_password="unused",
            created_at=1, is_active=True,
        ))
        self.store.commit()
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.store.close)

    def auth_scope(self):
        db = SimpleNamespace(
            execute=AsyncMock(side_effect=self.store.execute),
            commit=AsyncMock(side_effect=self.store.commit),
            get=AsyncMock(side_effect=self.store.get),
            add=self.store.add,
            flush=AsyncMock(side_effect=self.store.flush),
            refresh=AsyncMock(side_effect=self.store.refresh),
            delete=AsyncMock(side_effect=self.store.delete),
        )

        @asynccontextmanager
        async def scope():
            yield db

        return scope, db

    async def test_private_link_code_is_short_lived_single_use_and_creates_default_preferences(self):
        repository = zalo_assistant.ZaloAssistantRepository()
        scope, db = self.auth_scope()
        with patch.object(zalo_assistant, "auth_session_scope", scope), \
             patch.object(zalo_assistant.settings, "ZALO_LINK_CODE_TTL_SECONDS", 600):
            link = await repository.create_link_code(1, link_type="private", station_scope_mode="selected", allowed_bases=["S1"])
            binding, user = await repository.consume_link_code(link["code"], "private-chat", "sender", "Member")

            self.assertEqual(link["expires_in"], 30)
            self.assertEqual(link["station_scope_mode"], "all")
            self.assertEqual(link["allowed_bases"], [])
            self.assertEqual(user.username, "admin")
            self.assertEqual((binding.chat_id, binding.sender_id, binding.display_name), ("private-chat", "sender", "Member"))
            self.assertFalse(binding.onboarding_completed)
            preference = self.store.get(models.ZaloNotificationPreference, binding.id)
            self.assertTrue(preference.enabled)
            self.assertEqual(preference.min_severity, "critical")
            self.assertTrue(preference.critical_override)
            with self.assertRaisesRegex(ValueError, "không hợp lệ"):
                await repository.consume_link_code(link["code"], "other-chat", "sender")

        self.assertGreaterEqual(db.commit.await_count, 2)

    async def test_link_code_policy_validation_and_group_scope_are_enforced(self):
        repository = zalo_assistant.ZaloAssistantRepository()
        with self.assertRaises(ValueError):
            await repository.create_link_code(1, link_type="unexpected")
        with self.assertRaises(ValueError):
            await repository.create_link_code(1, link_type="group_public", station_scope_mode="unexpected")
        with self.assertRaisesRegex(ValueError, "ít nhất một trạm"):
            await repository.create_link_code(1, link_type="group_public", station_scope_mode="selected", allowed_bases=[])

        scope, _ = self.auth_scope()
        with patch.object(zalo_assistant, "auth_session_scope", scope), \
             patch.object(zalo_assistant.settings, "ZALO_LINK_CODE_TTL_SECONDS", 5):
            link = await repository.create_link_code(
                1, link_type="group_public", station_scope_mode="selected", allowed_bases=[" S2 ", "S1", "S1", " "]
            )
            binding, user = await repository.consume_group_link_code(link["code"], "group-chat", "group-admin", "Field team")

        self.assertEqual(link["expires_in"], 15)
        self.assertEqual(link["allowed_bases"], ["S1", "S2"])
        self.assertEqual(binding.binding_type, "group_public")
        self.assertEqual(binding.station_scope_mode, "selected")
        self.assertEqual(binding.allowed_bases, ["S1", "S2"])
        self.assertIsNone(binding.user_id)
        self.assertEqual(user.role, auth.Role.ADMIN)
        preference = self.store.get(models.ZaloNotificationPreference, binding.id)
        self.assertEqual(preference.scopes, {"mode": "selected", "allowed_bases": ["S1", "S2"]})
        with patch.object(zalo_assistant, "auth_session_scope", scope):
            with self.assertRaisesRegex(ValueError, "không hợp lệ"):
                await repository.consume_link_code(link["code"], "private-chat", "sender")


if __name__ == "__main__":
    unittest.main()
