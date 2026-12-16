#!/usr/bin/env bash
# feishu-direct 一键安装脚本（支持独立单文件二进制构建或源码软链开发态安装）
#
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/SNKK2/feishu-direct/main/install.sh | bash
#   ./install.sh                    # 默认：编译单文件独立二进制并安装到 ~/.local/bin/feishu（卸载源码目录后仍可运行）
#   ./install.sh --mode link        # 开发态：软链到 ~/.local/bin/feishu（修改源码即时生效，需要 Bun 运行时）
#   ./install.sh --dir /usr/local/bin

set -euo pipefail

MODE="bin"
INSTALL_DIR="${FEISHU_INSTALL_DIR:-$HOME/.local/bin}"
DEFAULT_REPO="https://github.com/SNKK2/feishu-direct.git"
REPO_URL="${FEISHU_DIRECT_REPO:-${FEISHU_CLI_REPO:-$DEFAULT_REPO}}"

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-bin}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:-$HOME/.local/bin}"
      shift 2
      ;;
    --repo)
      REPO_URL="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
feishu-direct 一键安装脚本

用法:
  ./install.sh [--mode bin|link] [--dir <安装目录>] [--repo <git_url>]

参数:
  --mode bin   编译单文件独立二进制并安装（默认，后续运行不依赖仓库路径）
  --mode link  创建软链接指向本仓库 bin/feishu（适合二次开发，改源码立即生效）
  --dir <dir>  可执行文件安装目录（默认 ~/.local/bin）
  --repo <url> 非仓库目录执行时自动拉取指定 Git 仓库后构建安装（默认 SNKK2/feishu-direct）
EOF
      exit 0
      ;;
    *)
      echo "未知参数: $1（运行 ./install.sh --help 查看帮助）" >&2
      exit 1
      ;;
  esac
done

if [ "$MODE" != "bin" ] && [ "$MODE" != "link" ]; then
  echo "不支持的 --mode: $MODE（可选: bin | link）" >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "未检测到 Bun 运行时，请先执行以下命令安装 Bun 后重试：" >&2
  echo "  curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

WORK_DIR=""
TMP_CLONE=""
cleanup() {
  if [ -n "$TMP_CLONE" ] && [ -d "$TMP_CLONE" ]; then
    rm -rf "$TMP_CLONE"
  fi
}
trap cleanup EXIT

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/bin/feishu" ] && [ -f "$SCRIPT_DIR/src/cli.ts" ]; then
  WORK_DIR="$SCRIPT_DIR"
elif [ -f "$(pwd)/bin/feishu" ] && [ -f "$(pwd)/src/cli.ts" ]; then
  WORK_DIR="$(pwd)"
elif [ -n "$REPO_URL" ]; then
  if [ "$MODE" = "link" ]; then
    echo "远程拉取模式不支持 --mode link，已自动切换为 --mode bin"
    MODE="bin"
  fi
  TMP_CLONE="$(mktemp -d "${TMPDIR:-/tmp}/feishu-direct-install.XXXXXX")"
  echo "正在拉取源码: $REPO_URL ..."
  git clone --depth 1 "$REPO_URL" "$TMP_CLONE"
  WORK_DIR="$TMP_CLONE"
else
  echo "当前目录不是 feishu-direct 仓库，请进入仓库目录执行或传入 --repo <git_url>" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
TARGET="$INSTALL_DIR/feishu"

if [ "$MODE" = "link" ]; then
  chmod +x "$WORK_DIR/bin/feishu"
  ln -sf "$WORK_DIR/bin/feishu" "$TARGET"
  echo "✓ 已创建开发态软链接: $TARGET -> $WORK_DIR/bin/feishu"
else
  echo "正在编译独立可执行二进制（零外部依赖）..."
  TMP_BIN="$INSTALL_DIR/.feishu.build.$$"
  bun build --compile "$WORK_DIR/src/cli.ts" --outfile "$TMP_BIN"
  chmod +x "$TMP_BIN"
  mv -f "$TMP_BIN" "$TARGET"
  echo "✓ 已安装独立可执行文件: $TARGET"
fi

# 检查 PATH
case ":$PATH:" in
  *":$INSTALL_DIR:"*)
    ;;
  *)
    SHELL_RC="$HOME/.zshrc"
    if [ "${SHELL##*/}" = "bash" ]; then
      SHELL_RC="$HOME/.bashrc"
    fi
    echo ""
    echo "提示: $INSTALL_DIR 尚未在 PATH 中，请执行以下两行使其永久生效："
    echo "  echo 'export PATH=\"$INSTALL_DIR:\$PATH\"' >> $SHELL_RC"
    echo "  source $SHELL_RC"
    ;;
esac

echo ""
echo "版本校验: $("$TARGET" --version --compact)"
echo ""
echo "下一步（10 秒完成授权，此后永久零弹窗）："
echo "  1. 运行: feishu login（将弹出独立隔离浏览器窗口，扫码登录一次飞书即可自动关闭）"
echo "  2. 开始使用: feishu api whoami / feishu base list --raw / feishu help"
echo ""
echo "（如需改为附着主 Chrome 远程调试，可运行 feishu init --attach）"
