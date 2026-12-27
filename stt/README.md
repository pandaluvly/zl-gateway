# Tin thoại thành chữ

App nhỏ chạy cạnh gateway: mỗi phút hỏi có tin thoại mới không, nghe bằng faster-whisper trên CPU, rồi ghi chữ về gateway. Không có app này thì gateway vẫn chạy bình thường, chỉ là tin thoại không có chữ.

Âm thanh không rời khỏi máy chủ và không ghi ra đĩa. Máy nghe có thể sai, nên API trả chữ ở trường `transcript`, không trộn vào `text`.

## Cài

1. Chuẩn bị một thư mục model dạng CTranslate2 (`model.bin`, `config.json`, `tokenizer.json`…). Tiếng Việt: đổi `vinai/PhoWhisper-large` sang CTranslate2 int8.
2. Tạo key: `node dist/cli.js key:create --name stt --all --transcribe`.
3. Build `docker build -t zl-gateway-stt stt`, chạy với thư mục model gắn chỉ đọc vào `/models`, trong mạng gọi được gateway.

| Biến | Ý nghĩa |
|---|---|
| `GATEWAY_URL` | địa chỉ gateway, ví dụ `http://gateway:8790` |
| `STT_GATEWAY_API_KEY` | key ở bước 2 |
| `STT_MODEL_DIR` | mặc định `/models` |
| `STT_CPU_THREADS` | mặc định `4` |
| `STT_MIN_FREE_MB` | RAM trống tối thiểu mới nghe, mặc định `4000` |
| `STT_LANGUAGE` | mặc định `vi` |

Nên giới hạn container: `--memory 4g --cpus 4 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges`.

Máy cần khoảng 3 GB RAM trong lúc nghe. Nghe xong app trả lại RAM. Tin hỏng được thử lại sau 10 phút, tối đa 3 lần. Tin dài quá 10 phút thì bỏ qua.
