# Source from Bash or Zsh to make plain agent names open the Herdr picker.
# The wrapper itself is installed independently and also works as herdr-agent TOOL.
if [ -x "$HOME/.local/bin/herdr-agent" ]; then
    codex() { command "$HOME/.local/bin/herdr-agent" codex "$@"; }
    claude() { command "$HOME/.local/bin/herdr-agent" claude "$@"; }
    nclaude() { command "$HOME/.local/bin/herdr-agent" nclaude "$@"; }
    opencode() { command "$HOME/.local/bin/herdr-agent" opencode "$@"; }
    pi() { command "$HOME/.local/bin/herdr-agent" pi "$@"; }
fi

# Bare hc opens the Space picker. Native subcommands pass through unchanged.
hc() {
  case $- in
    *i*) if [ "$#" -eq 0 ] && [ -t 0 ] && [ -t 1 ] && [ -r "$HOME/.config/agent-dev/herdr-session.py" ]; then
           command python3 -B "$HOME/.config/agent-dev/herdr-session.py" --console
           return
         fi ;;
  esac
  command hc "$@"
}
