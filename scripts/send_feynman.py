#!/usr/bin/env python3
"""
Discord 每日 4 卡費曼回想＋AI 批改（混合型教練）自動發送與同步腳本

模式：
  python3 scripts/send_feynman.py daily             -> 每天 20:00（台灣時間）發送當天早上的 4 張卡片費曼引導問題＋按鈕
  python3 scripts/send_feynman.py sync-cards        -> 同步 quiz/feynman_cards.json 到 Cloudflare KV
  python3 scripts/send_feynman.py register-commands -> 註冊斜線指令（含 /feynman 與 /mynotes，並保留原有 /rank /me 等）
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CARDS_DIR = ROOT / "cards"
STATE_FILE = ROOT / "state.json"
FEYNMAN_FILE = ROOT / "quiz" / "feynman_cards.json"
QUESTIONS_FILE = ROOT / "quiz" / "questions.json"

TW_TZ = timezone(timedelta(hours=8))

DISCORD_BOT_TOKEN = os.environ.get("DISCORD_BOT_TOKEN", "").strip()
DISCORD_APP_ID = os.environ.get("DISCORD_APP_ID", "").strip()
DISCORD_QUIZ_CHANNEL_ID = os.environ.get("DISCORD_QUIZ_CHANNEL_ID", "").strip()
QUIZ_WORKER_URL = os.environ.get("QUIZ_WORKER_URL", "").strip().rstrip("/")
QUIZ_ADMIN_SECRET = os.environ.get("QUIZ_ADMIN_SECRET", "").strip()
DRY_RUN = os.environ.get("DRY_RUN", "0") == "1"

DISCORD_API_BASE = "https://discord.com/api/v10"


def now_tw() -> datetime:
    return datetime.now(TW_TZ)


def load_json(path: Path, default):
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return default


def http_json(method: str, url: str, headers: dict, payload=None, timeout=30):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req_headers = {"User-Agent": "StudyFeynmanBot/1.0", **headers}
    if data is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            text = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(text) if text.strip() else {})
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {url}: {err_body}") from e


def natural_key(text: str):
    return [int(tok) if tok.isdigit() else tok for tok in re.split(r"(\d+)", text)]


def infer_fallback_today_cards(book_state: dict) -> list:
    current_book = book_state.get("current_book", "")
    if not current_book:
        return []
    book_dir = CARDS_DIR / current_book
    if not book_dir.exists():
        return []
    batches = sorted([p for p in book_dir.iterdir() if p.is_dir()], key=lambda p: natural_key(p.name))
    if not batches:
        return []
    next_idx = int(book_state.get("next_batch_index", 0))
    batch_idx = max(0, min(next_idx - 1, len(batches) - 1)) if next_idx > 0 else 0
    pngs = sorted([p for p in batches[batch_idx].iterdir() if p.suffix.lower() == ".png"], key=lambda p: natural_key(p.name))[:4]
    return [p.relative_to(ROOT).as_posix() for p in pngs]


def post_discord_message(payload: dict):
    if DRY_RUN:
        print("[DRY_RUN] Discord message:")
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return
    if not DISCORD_BOT_TOKEN or not DISCORD_QUIZ_CHANNEL_ID:
        raise RuntimeError("缺少環境變數 DISCORD_BOT_TOKEN 或 DISCORD_QUIZ_CHANNEL_ID")
    http_json(
        "POST",
        f"{DISCORD_API_BASE}/channels/{DISCORD_QUIZ_CHANNEL_ID}/messages",
        headers={"Authorization": f"Bot {DISCORD_BOT_TOKEN}"},
        payload=payload,
    )


def run_daily():
    tw = now_tw()
    today_str = tw.strftime("%Y-%m-%d")
    week_id = tw.strftime("%G-W%V")

    book_state = load_json(STATE_FILE, {})
    feynman_raw = load_json(FEYNMAN_FILE, {"cards": []})
    card_map = {c["card_path"]: c for c in feynman_raw.get("cards", []) if "card_path" in c}

    last_batch = book_state.get("last_book_batch") or {}
    today_cards = last_batch.get("cards", [])
    if not today_cards:
        today_cards = infer_fallback_today_cards(book_state)

    selected = [card_map[cp] for cp in today_cards if cp in card_map]
    if not selected:
        print("今日批次找不到對應的費曼引導卡，略過發送。")
        return

    round_id = f"{tw.strftime('%Y%m%d')}_f_{int(time.time()) % 10000}"
    expires_at = int((tw + timedelta(hours=36)).timestamp() * 1000)

    round_payload = {
        "round_id": round_id,
        "date": today_str,
        "week_id": week_id,
        "book": selected[0]["book"],
        "expires_at": expires_at,
        "cards": [
            {
                "index": i,
                "id": c["id"],
                "card_path": c["card_path"],
                "book": c["book"],
                "card_title": c["card_title"],
                "prompt": c["prompt"],
                "core_points": c["core_points"],
                "action": c.get("action", ""),
            }
            for i, c in enumerate(selected, 1)
        ],
    }

    if DRY_RUN:
        print(f"[DRY_RUN] Register feynman round {round_id} ({len(selected)} cards)")
    else:
        if not QUIZ_WORKER_URL or not QUIZ_ADMIN_SECRET:
            raise RuntimeError("缺少環境變數 QUIZ_WORKER_URL 或 QUIZ_ADMIN_SECRET")
        http_json(
            "POST",
            f"{QUIZ_WORKER_URL}/admin/register-feynman-round",
            headers={"Authorization": f"Bearer {QUIZ_ADMIN_SECRET}"},
            payload=round_payload,
        )

    # 開場訊息
    post_discord_message({
        "embeds": [
            {
                "title": f"🎤 每日費曼口說筆記｜{today_str}",
                "description": (
                    f"今晚的範圍是今天早上的 **{selected[0]['book']}**（共 **{len(selected)} 張**）。\n"
                    "不用背書！點下方按鈕 → 用手機鍵盤 **「麥克風語音轉文字」** 講 20～40 秒。\n\n"
                    "🤖 **混合型 AI 教練**（批改結果 **僅自己可見 🔒**）會幫你：\n"
                    "• ✨ 清掉贅詞、保留原意，存成可直接貼進 Obsidian 的筆記\n"
                    "• ✅ 肯定你講對的核心\n"
                    "• ⚠️ **直接點出哪裡講得不好／漏掉的核心**\n"
                    "• 🏆 4 張全講完自動領 **今日全制霸 Bonus**！\n\n"
                    "💡 隨時輸入 `/mynotes` 可一鍵匯出你親口講的精修筆記。"
                ),
                "color": 0x10B981,
            }
        ]
    })

    for i, c in enumerate(selected, 1):
        time.sleep(0.4)
        post_discord_message({
            "embeds": [
                {
                    "title": f"📝 第 {i}／{len(selected)} 張｜{c['card_title']}",
                    "description": f"**💬 {c['prompt']}**",
                    "color": 0x6366F1,
                    "footer": {
                        "text": f"📚 {c['book']}｜滿分100（核心/白話/生活連結/邏輯各25）｜≥50分過關｜≥70分算紮實｜批改僅自己可見"
                    },
                }
            ],
            "components": [
                {
                    "type": 1,
                    "components": [
                        {
                            "type": 2,
                            "style": 3,  # Success (Green)
                            "label": f"🎤 我來講第 {i} 張",
                            "custom_id": f"feynbtn:{round_id}:{i}",
                        }
                    ],
                }
            ],
        })

    print(f"成功發送 {len(selected)} 張費曼引導卡（round_id={round_id}）！")


def run_sync_cards():
    raw = load_json(FEYNMAN_FILE, {"cards": []})
    cards = raw.get("cards", [])
    if not cards:
        raise RuntimeError("feynman_cards.json 是空的！")
    if DRY_RUN:
        print(f"[DRY_RUN] Sync {len(cards)} feynman cards to KV")
        return
    if not QUIZ_WORKER_URL or not QUIZ_ADMIN_SECRET:
        raise RuntimeError("缺少環境變數 QUIZ_WORKER_URL 或 QUIZ_ADMIN_SECRET")
    status, resp = http_json(
        "POST",
        f"{QUIZ_WORKER_URL}/admin/sync-feynman-cards",
        headers={"Authorization": f"Bearer {QUIZ_ADMIN_SECRET}"},
        payload={"cards": cards},
    )
    print(f"費曼引導卡同步成功！（HTTP {status}，共 {resp.get('synced', len(cards))} 張）")


def run_register_commands():
    if not DRY_RUN and (not DISCORD_BOT_TOKEN or not DISCORD_APP_ID):
        raise RuntimeError("缺少環境變數 DISCORD_BOT_TOKEN 或 DISCORD_APP_ID")

    raw = load_json(QUESTIONS_FILE, {"questions": []})
    questions = raw.get("questions", []) if isinstance(raw, dict) else raw
    books = sorted({q["book"] for q in questions if q.get("book")})[:25]
    book_choices = [{"name": b, "value": b} for b in books]

    commands = [
        {
            "name": "feynman",
            "description": "查看今天的 4 張費曼口說卡片與完成進度（僅自己可見）",
            "type": 1,
        },
        {
            "name": "mynotes",
            "description": "匯出你親口講完、AI 去贅詞後的《巨人筆記》Markdown（僅自己可見）",
            "type": 1,
            "options": [
                {
                    "name": "count",
                    "description": "要匯出最近幾張筆記（預設 8 張，最多 20 張）",
                    "type": 4,
                    "required": False,
                    "min_value": 1,
                    "max_value": 20,
                }
            ],
        },
        {
            "name": "me",
            "description": "查看自己的積分、連勝天數、費曼輸出數與成就徽章（僅自己可見）",
            "type": 1,
        },
        {
            "name": "rank",
            "description": "查看本週排行榜與歷史總積分榜 Top 10",
            "type": 1,
        },
        {
            "name": "practice",
            "description": "隨時單人私密刷 3 題選擇題複習（保留備用）",
            "type": 1,
            "options": [
                {
                    "name": "book",
                    "description": "指定書籍",
                    "type": 3,
                    "required": False,
                    "choices": book_choices,
                }
            ],
        },
    ]

    if DRY_RUN:
        print("[DRY_RUN] Register commands:", json.dumps(commands, ensure_ascii=False, indent=2))
        return
    status, resp = http_json(
        "PUT",
        f"{DISCORD_API_BASE}/applications/{DISCORD_APP_ID}/commands",
        headers={"Authorization": f"Bot {DISCORD_BOT_TOKEN}"},
        payload=commands,
    )
    print(f"Slash commands 註冊成功！（HTTP {status}，共 {len(resp)} 個指令）")


def main():
    valid_modes = ("daily", "sync-cards", "register-commands")
    if len(sys.argv) < 2 or sys.argv[1] not in valid_modes:
        print(f"用法：python3 scripts/send_feynman.py [{'|'.join(valid_modes)}]")
        sys.exit(1)
    mode = sys.argv[1]
    if mode == "daily":
        run_daily()
    elif mode == "sync-cards":
        run_sync_cards()
    elif mode == "register-commands":
        run_register_commands()


if __name__ == "__main__":
    main()
