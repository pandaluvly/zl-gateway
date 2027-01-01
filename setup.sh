#!/usr/bin/env bash
# Tạo file .env cho docker-compose.yml: tự sinh khoá, và nối bot Telegram nếu bạn muốn.
# Không ghi đè .env đang có: mất SESSION_ENC_KEY là phải quét QR lại, mất POSTGRES_PASSWORD là không vào được database.
# Chạy không hỏi (CI, script): ./setup.sh --no-telegram
# ./setup.sh jobs: bật báo gấp, bản tin và bot Telegram, sau khi gateway đã đăng nhập Zalo.
set -Eeuo pipefail
cd "$(dirname "$0")"
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }

# Hỏi token bot và mã chat, kiểm bằng một mã thử. Xong thì có $token và $chat_id.
connect_telegram() {
  command -v curl >/dev/null || die "Thiếu lệnh curl. Cài rồi chạy lại."
  echo "1. Mở Telegram, nhắn @BotFather, gõ /newbot và làm theo. BotFather sẽ đưa một token."
  read -r -s -p "2. Dán token vào đây (không hiện ra màn hình): " token
  echo
  [[ "$token" =~ ^[0-9]+:[A-Za-z0-9_-]{20,}$ ]] || die "Token không đúng dạng. Chạy lại $again."
  read -r -p "3. Mở bot vừa tạo, bấm Start hoặc nhắn một câu, rồi quay lại đây bấm Enter. "
  # URL có token: đưa qua stdin để không hiện trong danh sách tiến trình.
  telegram() { printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$token" "$1" | curl -sS --max-time 20 -K - "${@:2}"; }
  # Khai allowed_updates: gateway ở chế độ xác nhận poll từng đặt bot chỉ nhận lượt bấm nút.
  updates=$(telegram getUpdates --data-urlencode 'allowed_updates=["message"]') || die "Không gọi được Telegram. Kiểm tra mạng rồi chạy lại."
  [[ "$updates" == *'"ok":true'* ]] || die "Telegram không nhận token này. Chạy lại $again."
  # Chỉ nhận chat riêng (mã dương). Ai cũng nhắn được cho bot, nên phải gửi mã thử để chắc đây là chat của bạn.
  chat_id=$(printf '%s' "$updates" | grep -oE '"chat":\{"id":[0-9]+' | tail -1 | grep -oE '[0-9]+$' || true)
  [ -n "$chat_id" ] || die "Chưa thấy tin nào gửi cho bot. Nhắn cho bot một câu rồi chạy lại $again."
  code=$(openssl rand -hex 3)
  sent=$(telegram sendMessage --data-urlencode "chat_id=$chat_id" --data-urlencode "text=Mã nối zl-gateway: $code") || die "Không gửi được tin thử. Chạy lại $again."
  [[ "$sent" == *'"ok":true'* ]] || die "Telegram không gửi được tin thử. Chạy lại $again."
  read -r -p "4. Bot vừa gửi bạn một mã. Gõ mã đó vào đây: " typed
  [ "$typed" = "$code" ] || die "Mã không khớp, chưa ghi gì. Có thể người khác vừa nhắn cho bot. Nhắn lại một câu cho bot rồi chạy lại $again."
}

# Giá trị của một biến trong .env; không có thì rỗng.
env_value() { sed -n "s/^$1=//p" .env | tail -1; }

# ask <câu hỏi> <gợi ý, lấy khi Enter> <số chữ tối đa>. Chữ này đi vào JSON, file env và prompt nên cấm ký tự có nghĩa riêng ở các chỗ đó.
ask() {
  local answer
  while true; do
    read -r -p "$1${2:+ [$2]}: " answer || die "Thiếu câu trả lời."
    answer=${answer:-$2}
    case "$answer" in
      "") echo "Chưa có chữ nào." >&2 ;;
      *[\"\'\\\$\`\<\>\[\]]*) echo "Bỏ các dấu ngoặc, ngoặc kép, nháy, \$ và gạch chéo ngược giúp nhé." >&2 ;;
      *) if [ "${#answer}" -ge 2 ] && [ "${#answer}" -le "$3" ]; then printf '%s' "$answer"; return; fi
        echo "Từ 2 tới $3 chữ thôi nhé." >&2 ;;
    esac
  done
}

setup_jobs() {
  again="./setup.sh jobs"
  [ -e .env ] || die "Chưa có .env. Làm phần Cài nhanh trong README trước, rồi chạy lại ./setup.sh jobs."
  [ ! -e .env.jobs ] || die "Đã có .env.jobs, giữ nguyên.
- Chạy lại các job: docker compose up -d --build
- Đổi cách gọi, nhãn nhóm, giờ báo: sửa profile/chu.json.
- Làm lại từ đầu: xoá .env.jobs rồi chạy lại ./setup.sh jobs."
  # Làm lại từ đầu thì dòng này đã có sẵn.
  compose_files="docker-compose.yml:docker-compose.jobs.yml"
  current_files=$(env_value COMPOSE_FILE)
  [ -z "$current_files" ] || [ "$current_files" = "$compose_files" ] || die "File .env đang đặt COMPOSE_FILE riêng. Bỏ dòng đó đi, hoặc tự thêm docker-compose.jobs.yml vào."
  # Hỏi database trước: gateway chưa đăng nhập thì dừng ngay, khỏi bắt trả lời các câu sau.
  # Chỉ nạp file chính: file jobs đòi .env.jobs, lúc này chưa có.
  export COMPOSE_FILE=docker-compose.yml
  owner_uid=$(docker compose exec -T db psql -U zalo_gateway -d zalo_gateway -Atc \
    "SELECT zalo_uid FROM accounts WHERE zalo_uid IS NOT NULL ORDER BY last_connected_at DESC NULLS LAST LIMIT 1" </dev/null) \
    || die "Không hỏi được database. Chạy docker compose up -d --wait rồi thử lại."
  [[ "$owner_uid" =~ ^[0-9]+$ ]] || die "Gateway chưa đăng nhập Zalo. Quét QR (bước 2 trong README), chạy gateway, rồi thử lại."

  token=$(env_value TELEGRAM_BOT_TOKEN)
  chat_id=$(env_value TELEGRAM_CHAT_ID)
  new_telegram=""
  if [ -z "$token" ] || [ -z "$chat_id" ]; then
    echo "Các job nhắn cho bạn qua một bot Telegram."
    connect_telegram
    new_telegram=1
  fi
  [[ "$chat_id" =~ ^[0-9]+$ ]] || die "TELEGRAM_CHAT_ID đang là nhóm. Các job chỉ nhắn vào chat riêng giữa bạn và bot: đổi TELEGRAM_CHAT_ID trong .env thành mã Telegram của bạn."

  zalo_name=$(ask "Tên Zalo của bạn, đúng như người khác thấy trong nhóm" "" 40)
  short_name=$(ask "Tên ngắn để ghi trong tin báo" "${zalo_name##* }" 40)
  call=$(ask "Bot gọi bạn là gì (anh, chị, bạn...)" "bạn" 20)
  self=$(ask "Bot tự xưng là gì" "em" 20)
  echo "Claude dùng để tóm tắt, soạn nháp và trả lời câu hỏi. Nội dung tin sẽ được gửi tới Claude bằng gói của bạn."
  echo "Lấy token: gõ claude setup-token trên máy có Claude Code. Chưa có thì bấm Enter: vẫn báo người chờ, tag tên, gọi nhỡ."
  read -r -s -p "Dán token Claude (không hiện ra màn hình), hoặc Enter để bỏ qua: " claude_token || die "Thiếu câu trả lời."
  echo
  [ -z "$claude_token" ] || [[ "$claude_token" =~ ^sk-ant-[A-Za-z0-9_-]{20,}$ ]] || die "Token Claude không đúng dạng. Chạy lại ./setup.sh jobs."

  # Tên key không dùng lại được, kể cả key đã thu hồi.
  key=$(docker compose exec -T gateway node dist/cli.js key:create --name "jobs-$(date +%Y%m%d-%H%M%S)" --all --tasks --outbox --events </dev/null) \
    || die "Không tạo được key. Xem docker compose ps, gateway phải đang chạy."
  [[ "$key" =~ ^zg_[^[:space:]]+$ ]] || die "Gateway trả key không đúng dạng."

  # Thư mục và profile phải đọc được từ user trong container; trong đó không có bí mật.
  mkdir -p profile
  chmod 755 profile
  if [ -e profile/chu.json ]; then
    echo "Giữ nguyên profile/chu.json đang có."
  else
    cat > profile/chu.json <<JSON
{
  "owner": { "name": "$short_name", "call": "$call", "self": "$self", "alias": null },
  "scope_tags": ["theo-doi"],
  "digest_sections": [{ "tag": "theo-doi", "title": "Nhóm đang theo dõi", "types": ["group"] }],
  "weekly_sections": [{ "title": "Nhóm đang theo dõi", "tags": ["theo-doi"] }],
  "alert": { "from_hour": 7, "to_hour": 23, "wait_hours": 3 },
  "quote": null,
  "reply_style": null,
  "sheet_daily": null
}
JSON
    chmod 644 profile/chu.json
  fi

  draft=$(mktemp .env.XXXXXX)
  jobs_draft=$(mktemp .env.XXXXXX)
  trap 'rm -f "$draft" "$jobs_draft"' EXIT
  {
    echo "# Do setup.sh tạo. Có bí mật: không gửi cho ai, không đưa lên git."
    for job in ALERT DIGEST BOT WEEKLY; do echo "${job}_GATEWAY_API_KEY=$key"; done
    echo "OWNER_UID=$owner_uid"
    echo "# Đổi tên hiển thị trên Zalo thì sửa ở đây; nhiều tên thì cách nhau dấu phẩy."
    echo "OWNER_MENTION_NAMES='$zalo_name'"
    if [ -n "$claude_token" ]; then
      echo "CLAUDE_CODE_OAUTH_TOKEN=$claude_token"
    else
      echo "# Có token Claude rồi thì thay dòng dưới bằng CLAUDE_CODE_OAUTH_TOKEN=<token>."
      echo "JOBS_NO_CLAUDE=1"
    fi
    echo "# Giờ Việt Nam. Tắt bớt job: JOBS_OFF=telegram-weekly,telegram-evening"
    echo "JOBS_DIGEST_AT=07:00"
    echo "JOBS_EVENING_AT=21:00"
    echo "JOBS_WEEKLY_AT=07:15"
    echo "JOBS_OFF="
  } > "$jobs_draft"
  {
    cat .env
    if [ -n "$new_telegram" ]; then
      echo "TELEGRAM_BOT_TOKEN=$token"
      echo "TELEGRAM_CHAT_ID=$chat_id"
    fi
    if [ -z "$current_files" ]; then
      echo "# Bật các job Telegram. Xoá dòng này rồi chạy docker compose up -d --remove-orphans là tắt."
      echo "COMPOSE_FILE=$compose_files"
    fi
  } > "$draft"
  mv "$jobs_draft" .env.jobs
  mv "$draft" .env

  cat <<'TEXT'
Đã tạo .env.jobs và profile/chu.json. Hai bước tiếp theo:
  docker compose up -d --build --wait   # chạy thêm các job
  docker compose logs jobs              # thấy "scheduler started" là được
Chat riêng được theo dõi hết. Nhóm thì chỉ nhóm có nhãn theo-doi:
  docker compose exec gateway node dist/cli.js tag:rule:add --tag theo-doi --regex 'một phần tên nhóm'
  docker compose exec gateway node dist/cli.js tag:apply-rules
TEXT
}

again="./setup.sh"
if [ "${1:-}" = "jobs" ]; then
  setup_jobs
  exit 0
fi

[ ! -e .env ] || die "Đã có file .env, giữ nguyên.
- Bật báo tin gấp, bản tin, bot Telegram: ./setup.sh jobs (tự nối bot nếu chưa có).
- Làm lại từ đầu, XOÁ hết tin đã lưu: docker compose down -v, đổi tên .env, rồi chạy lại. Chỉ đổi tên .env thì gateway không vào được database cũ."
command -v openssl >/dev/null || die "Thiếu lệnh openssl. Cài rồi chạy lại."

token=""
chat_id=""
if [ "${1:-}" != "--no-telegram" ]; then
  echo "Bot Telegram dùng để báo khi gateway mất kết nối. Không có cũng chạy được."
  read -r -p "Nối bot Telegram bây giờ? [y/N] " answer
  if [[ "$answer" =~ ^[Yy] ]]; then
    connect_telegram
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
Muốn có báo tin gấp, bản tin sáng và bot Telegram thì chạy thêm: ./setup.sh jobs
TEXT
