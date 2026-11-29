import unittest
from unittest.mock import patch

from app.zalo_bot.conversation import ConversationMixin


class ZaloIntentMatchingTests(unittest.TestCase):
    @patch("app.zalo_bot.conversation._is_cors_status_question", return_value=False)
    def test_station_configuration_commands(self, _status_question):
        for text, command in (
            ("sửa cấu hình trạm HN", "configset"),
            ("xem cấu hình station HN", "config"),
            ("cấu hình HN", "config"),
        ):
            with self.subTest(text=text):
                self.assertEqual(ConversationMixin._detect_natural_language_intent(text), (command, ["hn"]))

    @patch("app.zalo_bot.conversation._is_cors_status_question", return_value=False)
    def test_rover_commands_do_not_target_stations(self, _status_question):
        for text, command in (("xóa rover ABC", "roverdelete"), ("khóa rover ABC", "roverblock")):
            with self.subTest(text=text):
                self.assertEqual(ConversationMixin._detect_natural_language_intent(text), (command, ["abc"]))


if __name__ == "__main__":
    unittest.main()
