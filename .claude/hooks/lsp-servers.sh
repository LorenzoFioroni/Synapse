#!/bin/sh
# Claude Code SessionStart hook: install the language servers that the pyright-lsp and
# typescript-lsp plugins start, once per machine. Never blocks a session: any failure is ignored.
command -v npm >/dev/null 2>&1 || exit 0
need=""
command -v pyright-langserver >/dev/null 2>&1 || need="$need pyright"
command -v typescript-language-server >/dev/null 2>&1 || need="$need typescript-language-server typescript"
[ -z "$need" ] && exit 0
# Global install where allowed (cloud sessions run as root), else into ~/.local (bin on PATH).
npm install -g --silent $need >/dev/null 2>&1 ||
  npm install -g --silent --prefix "$HOME/.local" $need >/dev/null 2>&1
exit 0
