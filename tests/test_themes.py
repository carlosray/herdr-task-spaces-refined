import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('layout_installer', Path(__file__).parents[1] / 'install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

PALETTES = {
    'catppuccin-mocha': ('#1e1e2e', '#cdd6f4', '#f38ba8'),
    'tokyo-night': ('#1a1b26', '#c0caf5', '#f7768e'),
    'dracula': ('#282a36', '#f8f8f2', '#ff5555'),
    'one-dark-pro': ('#282c34', '#abb2bf', '#e05561'),
}


def contrast(a, b):
    def luminance(color):
        channels = [int(color[i:i+2], 16) / 255 for i in (1, 3, 5)]
        return sum(weight * (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
                   for weight, c in zip((0.2126, 0.7152, 0.0722), channels))
    dark, light = sorted((luminance(a), luminance(b)))
    return (light + 0.05) / (dark + 0.05)


class ThemeTests(TestCase):
    def install(self, home):
        opts = SimpleNamespace(no_automations=True, no_wrapper=True, no_instructions=True, no_hooks=True)
        app = home / 'app'
        with patch.dict(os.environ, {'HERDR_APP_HOME': str(app)}), patch.object(installer, 'ensure_dependencies'):
            installer.desktop_install(home, home / 'backup', opts, {})
        return app

    def test_fresh_install_adds_native_palettes_without_selecting_one(self):
        with TemporaryDirectory() as folder:
            app = self.install(Path(folder))
            themes = app / 'themes'
            self.assertEqual({p.stem for p in themes.glob('*.json')}, set(PALETTES))
            for name in PALETTES:
                relative = Path('themes') / f'{name}.json'
                self.assertEqual((app / relative).read_bytes(), (installer.ROOT / relative).read_bytes())
            notices = themes / 'task-spaces-refined-licenses'
            self.assertEqual({path.name for path in notices.glob('*.txt')}, {
                'catppuccin-mocha-MIT.txt', 'tokyo-night-Apache-2.0.txt', 'dracula-MIT.txt', 'one-dark-pro-MIT.txt',
            })
            self.assertNotIn('theme', json.loads((app / 'settings.json').read_text()))
            layout = app / f'layouts/{installer.LAYOUT}.json'
            self.assertEqual(layout.read_bytes(), (installer.ROOT / layout.relative_to(app)).read_bytes())
            self.assertFalse((app / 'layouts/.state').exists())

    def test_upgrade_keeps_theme_preferences_and_same_name_custom_palettes(self):
        with TemporaryDirectory() as folder:
            home = Path(folder)
            app = home / 'app'
            settings = app / 'settings.json'
            state = app / f'layouts/.state/{installer.LAYOUT}.json'
            custom = app / 'themes/dracula.json'
            preferences = {
                settings: b'{"appearance":"light","theme":{"dark":"dracula","light":"paper"},"sounds":{"enabled":false}}\n',
                state: b'{"theme":{"dark":"dracula","light":"paper"}}\n',
                custom: b'{"background":"#222222","foreground":"#eeeeee"}\n',
            }
            for path, contents in preferences.items():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(contents)
            layout = app / f'layouts/{installer.LAYOUT}.json'
            overrides = {'theme': {'light': 'paper', 'dark': 'dracula'}, 'colors': {'accent': '#123abc'}}
            layout.write_text(json.dumps({'id': 'old-root', **overrides}))

            self.install(home)
            self.install(home)

            for path, contents in preferences.items():
                self.assertEqual(path.read_bytes(), contents, path)
            expected = json.loads((installer.ROOT / layout.relative_to(app)).read_text())
            self.assertEqual(json.loads(layout.read_text()), {**expected, **overrides})
            self.assertEqual({p.stem for p in custom.parent.glob('*.json')}, set(PALETTES))

    def test_palette_can_render_terminal_and_ui_text_with_contrast(self):
        for name, (background, foreground, red) in PALETTES.items():
            with self.subTest(theme=name):
                theme = json.loads((installer.ROOT / f'themes/{name}.json').read_text())
                self.assertEqual((theme['background'], theme['foreground'], theme['ansi'][1]),
                                 (background, foreground, red))
                self.assertEqual(len(theme['ansi']), 16)
                colors = theme['colors']
                for value in [background, foreground, theme['selection'], theme['cursor'], *theme['ansi'], *colors.values()]:
                    self.assertRegex(value, r'^#[0-9a-f]{6}$')
                for fg, bg in [(foreground, background), (foreground, theme['selection']),
                               (colors['accent'], colors['chrome']), (colors['accent_foreground'], colors['accent']),
                               (colors['solid_foreground'], colors['solid'])]:
                    self.assertGreaterEqual(contrast(fg, bg), 4.5, (fg, bg))
                for fg in ('foreground', 'muted', 'dim'):
                    for bg in ('background', 'canvas', 'chrome', 'surface', 'popover', 'raised', 'hover', 'selected'):
                        self.assertGreaterEqual(contrast(colors[fg], colors[bg]), 4.5, (fg, bg))
                for fg in ('working', 'blocked', 'done', 'idle', 'unknown'):
                    self.assertGreaterEqual(contrast(colors[fg], colors['chrome']), 4.5, fg)
