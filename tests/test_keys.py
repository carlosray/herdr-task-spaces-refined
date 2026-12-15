import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("layout_installer", Path(__file__).parents[1] / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class KeyBindingsTests(TestCase):
    def test_install_leaves_ctrl_w_to_the_terminal_and_preserves_user_bindings(self):
        scope = f"layout:{installer.LAYOUT}"
        options = SimpleNamespace(no_automations=True, no_wrapper=True, no_instructions=True, no_hooks=True)
        for existing, expected in ((None, None), ("better-tabs-refined.close-tab", None), ("terminal", "terminal")):
            with self.subTest(existing=existing), TemporaryDirectory() as folder:
                home = Path(folder)
                path = home / "keys.json"
                original = {
                    scope: {"cmd-w": "tab.close"},
                    "global": {"alt-w": "app.palette"},
                }
                if existing is not None:
                    original[scope]["ctrl-w"] = existing
                path.write_text(json.dumps(original))

                with patch.dict(os.environ, {"HERDR_APP_HOME": folder}), patch.object(installer, "ensure_dependencies"):
                    installer.desktop_install(home, home / "backup", options, {})

                installed = json.loads(path.read_text())
                self.assertEqual(installed[scope].get("ctrl-w"), expected)
                self.assertEqual(installed[scope]["cmd-w"], "tab.close")
                self.assertEqual(installed[scope]["cmd-shift-w"], "better-tabs-refined.close-pane")
                self.assertEqual(installed["global"], original["global"])
                for style in ("task-spaces-glass", "task-spaces-islands"):
                    self.assertEqual(installed[f"layout:{style}"], installed[scope])
                    self.assertTrue((home / "layouts" / f"{style}.png").is_file())
                    self.assertTrue((home / "layouts" / f"{style}.json").is_file())

    def test_cmd_w_closes_the_active_pane_on_install_and_upgrade(self):
        scope = f"layout:{installer.LAYOUT}"
        close_pane = "better-tabs-refined.close-pane"
        for previous in (None, "better-tabs-refined.close-tab", "terminal"):
            with self.subTest(previous=previous), TemporaryDirectory() as folder:
                root = Path(folder)
                path = root / "keys.json"
                path.write_text(json.dumps({scope: {"cmd-w": previous} if previous else {}}))

                installer.install_keys(path, root / "backup")

                installed = json.loads(path.read_text())[scope]
                self.assertEqual(installed["cmd-w"], "terminal" if previous == "terminal" else close_pane)
                self.assertEqual(installed["cmd-shift-w"], close_pane)
                self.assertNotIn("ctrl-w", installed)
