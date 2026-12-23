#!/usr/bin/env bash
# Tạo file .env cho docker-compose.yml: tự sinh khoá, và nối bot Telegram nếu bạn muốn.
# Không ghi đè .env đang có: mất SESSION_ENC_KEY là phải quét QR lại, mất POSTGRES_PASSWORD là không vào được database.
# Chạy không hỏi (CI, script): ./setup.sh --no-telegram
set -Eeuo pipefail
cd "$(dirname "$0")"
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }

[ ! -e .env ] || die "Đã có file .env, giữ nguyên.
- Thêm Telegram: tự ghi TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID vào .env.
- Làm lại từ đầu, XOÁ hết tin đã lưu: docker compose down -v, đổi tên .env, rồi chạy lại. Chỉ đổi tên .env thì gateway không vào được database cũ."
command -v openssl >/dev/null || die "Thiếu lệnh openssl. Cài rồi chạy lại."

token=""
chat_id=""
if [ "${1:-}" != "--no-telegram" ]; then
  echo "Bot Telegram dùng để báo khi gateway mất kết nối. Không có cũng chạy được."
  read -r -p "Nối bot Telegram bây giờ? [y/N] " answer
  if [[ "$answer" =~ ^[Yy] ]]; then
    command -v curl >/dev/null || die "Thiếu lệnh curl. Cài rồi chạy lại."
    echo "1. Mở Telegram, nhắn @BotFather, gõ /newbot và làm theo. BotFather sẽ đưa một token."
    read -r -s -p "2. Dán token vào đây (không hiện ra màn hình): " token
    echo
    [[ "$token" =~ ^[0-9]+:[A-Za-z0-9_-]{20,}$ ]] || die "Token không đúng dạng. Chạy lại ./setup.sh."
    read -r -p "3. Mở bot vừa tạo, bấm Start hoặc nhắn một câu, rồi quay lại đây bấm Enter. "
    # URL có token: đưa qua stdin để không hiện trong danh sách tiến trình.
    telegram() { printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$token" "$1" | curl -sS --max-time 20 -K - "${@:2}"; }
    # Khai allowed_updates: gateway ở chế độ xác nhận poll từng đặt bot chỉ nhận lượt bấm nút.
    updates=$(telegram getUpdates --data-urlencode 'allowed_updates=["message"]') || die "Không gọi được Telegram. Kiểm tra mạng rồi chạy lại."
    [[ "$updates" == *'"ok":true'* ]] || die "Telegram không nhận token này. Chạy lại ./setup.sh."
    # Chỉ nhận chat riêng (mã dương). Ai cũng nhắn được cho bot, nên phải gửi mã thử để chắc đây là chat của bạn.
    chat_id=$(printf '%s' "$updates" | grep -oE '"chat":\{"id":[0-9]+' | tail -1 | grep -oE '[0-9]+$' || true)
    [ -n "$chat_id" ] || die "Chưa thấy tin nào gửi cho bot. Nhắn cho bot một câu rồi chạy lại ./setup.sh."
    code=$(openssl rand -hex 3)
    sent=$(telegram sendMessage --data-urlencode "chat_id=$chat_id" --data-urlencode "text=Mã nối zl-gateway: $code") || die "Không gửi được tin thử. Chạy lại ./setup.sh."
    [[ "$sent" == *'"ok":true'* ]] || die "Telegram không gửi được tin thử. Chạy lại ./setup.sh."
    read -r -p "4. Bot vừa gửi bạn một mã. Gõ mã đó vào đây: " typed
    [ "$typed" = "$code" ] || die "Mã không khớp, chưa ghi gì. Có thể người khác vừa nhắn cho bot. Nhắn lại một câu cho bot rồi chạy lại ./setup.sh."
  fi
fi

# Gán trước rồi mới ghi: openssl hỏng thì dừng ở đây, không để lại .env thiếu khoá.
password=$(openssl rand -hex 24)
session_key=$(openssl rand -base64 32)
[ "${#password}" = 48 ] && [ "${#session_key}" = 44 ] || die "openssl không sinh được khoá."
draft=$(mktemp .env.XXXXXX)
trap 'rm -f "$draft"' EXIT
{
  echo "# Do setup.sh tạo. Có bí mật: không gửi cho ai, không đưa lên git. Nên cất một bản ở nơi giữ mật khẩu."
  echo "POSTGRES_PASSWORD=$password"
  echo "SESSION_ENC_KEY=$session_key"
  echo "# off: không bao giờ gửi tin. approve: gửi khi có người bấm Gửi trên nháp."
  echo "SEND_MODE=off"
  echo "# Cách bạn đồng ý việc nặng. off: từ chối hết. cli: gõ lệnh trong container. telegram: bấm nút trên tin của bot."
  echo "CONFIRM_CHANNEL=off"
  if [ -n "$token" ]; then
    echo "TELEGRAM_BOT_TOKEN=$token"
    echo "TELEGRAM_CHAT_ID=$chat_id"
  fi
} > "$draft"
mv "$draft" .env

cat <<'TEXT'
Đã tạo .env. Hai bước tiếp theo:
  docker compose run --rm login   # quét mã QR hiện trên màn hình bằng app Zalo
  docker compose up -d --wait     # chạy gateway
TEXT
