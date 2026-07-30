#!/usr/bin/env bash
# ============================================================================
# 墨阅书斋 · 一键部署脚本
# 自动拉取最新镜像、向导式配置、启动服务。
#
# 用法：
#   curl -fsSL https://github.com/epiphany131/novel-platform/raw/master/deploy.sh | bash
#   或
#   wget -qO- https://github.com/epiphany131/novel-platform/raw/master/deploy.sh | bash
#   或
#   chmod +x deploy.sh && ./deploy.sh
#
# 前置依赖：Docker（20.10+）与 Docker Compose（v2 或 v1）
# ============================================================================
set -euo pipefail

# ---- 颜色 ----
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# ---- 辅助函数 ----
info()  { echo -e "${CYAN}[信息]${NC} $*"; }
ok()    { echo -e "${GREEN}[成功]${NC} $*"; }
warn()  { echo -e "${YELLOW}[注意]${NC} $*"; }
error() { echo -e "${RED}[错误]${NC} $*" >&2; exit 1; }

# ============================================================================
# 1. 检查环境
# ============================================================================
echo -e "${CYAN}═══════════════════════════════════════════════════${NC}"
echo -e "${CYAN}      墨阅书斋 · Novel Platform  一键部署${NC}"
echo -e "${CYAN}═══════════════════════════════════════════════════${NC}"
echo ""

# 检查 Docker
if ! command -v docker &>/dev/null; then
  error "未找到 Docker。请先安装 Docker：https://docs.docker.com/engine/install/"
fi

DOCKER_VER=$(docker --version 2>/dev/null | grep -oP '\d+\.\d+\.\d+' | head -1)
info "Docker 版本：${DOCKER_VER}"

# 检查 Docker Compose（v2: docker compose / v1: docker-compose）
COMPOSE_CMD=""
if docker compose version &>/dev/null; then
  COMPOSE_CMD="docker compose"
elif docker-compose version &>/dev/null; then
  COMPOSE_CMD="docker-compose"
else
  error "未找到 Docker Compose。请先安装：https://docs.docker.com/compose/install/"
fi
info "Docker Compose：${COMPOSE_CMD} ($(${COMPOSE_CMD} version 2>/dev/null | head -1))"

# 检查 86Box 架构
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64|aarch64|arm64) ;;
  *) warn "架构 ${ARCH} 未正式测试，镜像可能不可用" ;;
esac

echo ""

# ============================================================================
# 2. 交互式配置
# ============================================================================

# 部署目录
DEFAULT_DIR="$HOME/novel-platform"
read -r -p "安装目录 [${DEFAULT_DIR}]: " INSTALL_DIR
INSTALL_DIR="${INSTALL_DIR:-$DEFAULT_DIR}"
INSTALL_DIR="${INSTALL_DIR/#\~/$HOME}"
mkdir -p "$INSTALL_DIR" || error "无法创建目录：${INSTALL_DIR}"
cd "$INSTALL_DIR"
info "部署目录：${INSTALL_DIR}"

echo ""

# 端口号
DEFAULT_PORT="3111"
read -r -p "服务端口号 [${DEFAULT_PORT}]: " PORT
PORT="${PORT:-$DEFAULT_PORT}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  error "端口号必须是 1-65535 之间的整数"
fi

# 管理员用户名
DEFAULT_USER="admin"
read -r -p "管理员用户名 [${DEFAULT_USER}]: " ADMIN_USER
ADMIN_USER="${ADMIN_USER:-$DEFAULT_USER}"
if [ -z "$ADMIN_USER" ]; then
  error "管理员用户名不能为空"
fi

# 管理员密码
DEFAULT_PASS=""
while [ -z "$ADMIN_PASS" ]; do
  read -r -s -p "管理员密码 (至少 10 位，留空随机生成): " ADMIN_PASS
  echo ""
  if [ -z "$ADMIN_PASS" ]; then
    ADMIN_PASS=$(tr -dc 'A-Za-z0-9!@#$%^&*()_+' < /dev/urandom 2>/dev/null | head -c 20 || openssl rand -base64 15 2>/dev/null || date +%s | sha256sum | base64 | head -c 20)
    echo "  已自动生成密码：${ADMIN_PASS}"
    echo -e "  ${YELLOW}请务必保存此密码！启动后可用此密码登录。${NC}"
  elif [ ${#ADMIN_PASS} -lt 10 ]; then
    echo "  密码长度不足 10 位，请重新输入"
    ADMIN_PASS=""
  fi
done

# 站点名称
DEFAULT_SITE="墨阅书斋"
read -r -p "站点名称 [${DEFAULT_SITE}]: " SITE_NAME
SITE_NAME="${SITE_NAME:-$DEFAULT_SITE}"

echo ""
echo -e "${CYAN}═══════════════════════════════════════════════════${NC}"
echo "  配置摘要："
echo "    安装目录：${INSTALL_DIR}"
echo "    端口号：  ${PORT}"
echo "    管理员：  ${ADMIN_USER}"
echo "    站点名：  ${SITE_NAME}"
echo -e "${CYAN}═══════════════════════════════════════════════════${NC}"
echo ""

# ============================================================================
# 3. 写入配置文件
# ============================================================================
info "写入 .env 配置文件..."

cat > .env <<ENVEOF
ADMIN_USERNAME=${ADMIN_USER}
ADMIN_PASSWORD=${ADMIN_PASS}
SITE_NAME=${SITE_NAME}
HTTP_BIND=0.0.0.0
HTTP_PORT=${PORT}
COOKIE_SECURE=false
TRUST_PROXY=0
ALLOW_REGISTRATION=true
COVER_MAX_FILE_SIZE=2097152
ENVEOF

ok ".env 文件已创建"

# ============================================================================
# 4. 生成 docker-compose.yml
# ============================================================================
info "生成 docker-compose.yml..."

cat > docker-compose.yml <<COMPOSEEOF
services:
  novel-platform:
    image: ghcr.io/epiphany131/novel-platform:latest
    container_name: novel-platform
    restart: unless-stopped
    ports:
      - "${PORT}:${PORT}"
    env_file: .env
    environment:
      - HTTP_BIND=0.0.0.0
      - HTTP_PORT=${PORT}
    volumes:
      - novel-data:/app/data
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://localhost:${PORT}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 15s

volumes:
  novel-data:
COMPOSEEOF

ok "docker-compose.yml 已生成"

# ============================================================================
# 5. 拉取镜像并启动
# ============================================================================
echo ""
info "拉取最新镜像..."
${COMPOSE_CMD} pull 2>&1 | tail -3

echo ""
info "启动服务..."
${COMPOSE_CMD} up -d 2>&1

echo ""

# ============================================================================
# 6. 验证启动
# ============================================================================
sleep 3
if ${COMPOSE_CMD} ps 2>/dev/null | grep -q "Up"; then
  ok "服务已成功启动！"
  echo ""
  echo -e "  ${GREEN}访问地址：${NC} http://localhost:${PORT}"
  echo -e "  ${GREEN}管理登录：${NC} http://localhost:${PORT}/login"
  echo -e "  ${GREEN}管理员：  ${NC} ${ADMIN_USER}"
  echo ""
  echo -e "  ${YELLOW}首次登录后系统会强制要求修改密码。${NC}"
  echo ""
  echo -e "  ${CYAN}管理后台：${NC} http://localhost:${PORT}/admin"
  echo -e "  ${CYAN}常用命令：${NC}"
  echo "    cd ${INSTALL_DIR}"
  echo "    ${COMPOSE_CMD} logs -f        # 查看实时日志"
  echo "    ${COMPOSE_CMD} down           # 停止服务"
  echo "    ${COMPOSE_CMD} up -d          # 重新启动"
  echo "    ${COMPOSE_CMD} pull           # 更新到最新版"
  echo "    ${COMPOSE_CMD} up -d          # 重启应用更新"
  echo ""
else
  warn "服务似乎未正常运行，请检查日志："
  echo "  cd ${INSTALL_DIR} && ${COMPOSE_CMD} logs"
fi
