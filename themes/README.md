# Native Herdr themes

The desktop installer adds these palettes to `HERDR_APP_HOME/themes` (`~/.config/herdr-app/themes` by default). It leaves your selection and any same-named theme file in place. The host-only installer does not install desktop themes.

In Herdr, open **Settings → Look** and choose a theme for the displayed layout. You can also select it explicitly with `herdr-app do app.theme --name catppuccin-mocha` (or another name from the table). These are dark themes; a layout that follows system appearance keeps its existing light theme. Verified with Herdr App 0.1.19.

| Theme | Native name | Upstream palette and license |
| --- | --- | --- |
| Catppuccin Mocha | `catppuccin-mocha` | [Catppuccin's Kitty port](https://github.com/catppuccin/kitty/blob/177d447f0c3626959ef001b4605f5d844541fd63/themes/mocha.conf) and [Mocha palette](https://github.com/catppuccin/palette/blob/07d02aa110ef9eb7e7427afca5c73ba9cf7f8ebd/palette.json); [MIT](task-spaces-refined-licenses/catppuccin-mocha-MIT.txt) |
| Tokyo Night | `tokyo-night` | [Folke Lemaitre's Night palette](https://github.com/folke/tokyonight.nvim/blob/d8e9ca64c0b8e574051f14bf1486ecd12b81de89/lua/tokyonight/colors/night.lua) and [generated Kitty port](https://github.com/folke/tokyonight.nvim/blob/d8e9ca64c0b8e574051f14bf1486ecd12b81de89/extras/kitty/tokyonight_night.conf); [Apache-2.0 repository license](task-spaces-refined-licenses/tokyo-night-Apache-2.0.txt) (the generated port header says MIT) |
| Dracula | `dracula` | [Dracula's Kitty port](https://github.com/dracula/kitty/blob/87717a3f00e3dff0fc10c93f5ff535ea4092de70/dracula.conf); [MIT](task-spaces-refined-licenses/dracula-MIT.txt) |
| One Dark Pro | `one-dark-pro` | [Binaryify's One Dark Pro for VS Code](https://github.com/Binaryify/OneDark-Pro/blob/c2f18e25bd971c25dbbdb15df153d5fefd62b5cf/themes/OneDark-Pro.json); [MIT](task-spaces-refined-licenses/one-dark-pro-MIT.txt) |

Each adaptation keeps the upstream 16 terminal ANSI colors and maps the upstream palette to Herdr's UI tokens. Catppuccin uses Surface1 for terminal selection to keep the foreground readable, and an intermediate surface for selected UI rows. One Dark Pro's translucent selection is composited on its terminal background. Dracula uses a few intermediate colors for readable secondary text and hover states. The themes only change colors, not layout geometry.
