#!/usr/bin/env bash
# Tạo file .env cho docker-compose.yml: tự sinh khoá, và nối bot Telegram nếu bạn muốn.
# Không ghi đè .env đang có: mất SESSION_ENC_KEY là phải quét QR lại, mất POSTGRES_PASSWORD là không vào được database.
# Chạy không hỏi (CI, script): ./setup.sh --no-telegram
set -Eeuo pipefail
cd "$(dirname "$0")"
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }

[ ! -e .env ] || die "Đã có file .env, giữ nguyên. Muốn làm lại từ đầu thì tự đổi tên file đó trước."
for tool in openssl curl; do command -v "$tool" >/dev/null || die "Thiếu lệnh $tool. Cài rồi chạy lại."; done

token=""
chat_id=""
if [ "${1:-}" != "--no-telegram" ]; then
  echo "Bot Telegram dùng để báo khi gateway mất kết nối. Không có cũng chạy được."
  read -r -p "Nối bot Telegram bây giờ? [y/N] " answer
  if [[ "$answer" =~ ^[Yy] ]]; then
    echo "1. Mở Telegram, nhắn @BotFather, gõ /newbot và làm theo. BotFather sẽ đưa một token."
    read -r -s -p "2. Dán token vào đây (không hiện ra màn hình): " token
    echo
    [[ "$token" =~ ^[0-9]+:[A-Za-z0-9_-]{20,}$ ]] || die "Token không đúng dạng. Chạy lại ./setup.sh."
    read -r -p "3. Mở bot vừa tạo, bấm Start hoặc nhắn một câu, rồi quay lại đây bấm Enter. "
    # URL có token: đưa qua stdin để không hiện trong danh sách tiến trình.
    updates=$(printf 'url = "https://api.telegram.org/bot%s/getUpdates"\n' "$token" | curl -sS --max-time 20 -K -) || die "Không gọi được Telegram. Kiểm tra mạng rồi chạy lại."
    [[ "$updates" == *'"ok":true'* ]] || die "Telegram không nhận token này. Chạy lại ./setup.sh."
    chat_id=$(printf '%s' "$updates" | grep -oE '"chat":\{"id":-?[0-9]+' | tail -1 | grep -oE -- '-?[0-9]+$' || true)
    [ -n "$chat_id" ] || die "Chưa thấy tin nào gửi cho bot. Nhắn cho bot một câu rồi chạy lại ./setup.sh."
    echo "Đã tìm ra mã chat: $chat_id"
  fi
fi

{
  echo "# Do setup.sh tạo. Có bí mật: không gửi cho ai, không đưa lên git. Nên cất một bản ở nơi giữ mật khẩu."
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
  echo "SESSION_ENC_KEY=$(openssl rand -base64 32)"
  echo "# off: không bao giờ gửi tin. approve: gửi khi có người bấm Gửi trên nháp."
  echo "SEND_MODE=off"
  if [ -n "$token" ]; then
    echo "TELEGRAM_BOT_TOKEN=$token"
    echo "TELEGRAM_CHAT_ID=$chat_id"
  fi
} > .env

cat <<'TEXT'
Đã tạo .env. Hai bước tiếp theo:
  docker compose run --rm login   # quét mã QR hiện trên màn hình bằng app Zalo
  docker compose up -d            # chạy gateway
TEXT
