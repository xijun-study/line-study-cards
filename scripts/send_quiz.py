#!/usr/bin/env python3
"""
Discord 讀書卡片小測驗＋遊戲化排行榜自動發題與結算腳本（GitHub Actions 定時執行）

模式：
  python3 scripts/send_quiz.py daily             -> 週一～週六 20:00（台灣時間）發 3 題（考當天早上 07:00 發的 4 張新卡）
  python3 scripts/send_quiz.py weekend           -> 每週日 20:00（台灣時間）發 6 題「週末大挑戰」（雙倍分數，考本週未考過的卡）
  python3 scripts/send_quiz.py summary           -> 每週日 22:00（台灣時間）公布本週排行榜冠軍與歷史總積分榜
  python3 scripts/send_quiz.py register-commands -> 註冊 /rank 與 /me 斜線指令到 Discord（只需執行一次）

環境變數：
  DISCORD_BOT_TOKEN        : Discord Bot Token
  DISCORD_APP_ID           : Discord Application ID（register-commands 需要）
  DISCORD_QUIZ_CHANNEL_ID  : #🏆每日測驗與排行 頻道 ID
  QUIZ_WORKER_URL          : Cloudflare Worker 網址（例如 https://discord-study-quiz-worker.xxx.workers.dev）
  QUIZ_ADMIN_SECRET        : 與 Cloudflare Worker ADMIN_SECRET 相同的驗證密鑰
  DRY_RUN                  : 設為 1 時僅印出模擬結果，不實際發送 API
"""
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CARDS_DIR = ROOT / "cards"
STATE_FILE = ROOT / "state.json"
QUESTIONS_FILE = ROOT / "quiz" / "questions.json"
QUIZ_STATE_FILE = ROOT / "quiz" / "quiz_state.json"

TW_TZ = timezone(timedelta(hours=8))

DISCORD_BOT_TOKEN = os.environ.get("DISCORD_BOT_TOKEN", "").strip()
DISCORD_APP_ID = os.environ.get("DISCORD_APP_ID", "").strip()
DISCORD_QUIZ_CHANNEL_ID = os.environ.get("DISCORD_QUIZ_CHANNEL_ID", "").strip()
QUIZ_WORKER_URL = os.environ.get("QUIZ_WORKER_URL", "").strip().rstrip("/")
QUIZ_ADMIN_SECRET = os.environ.get("QUIZ_ADMIN_SECRET", "").strip()
DRY_RUN = os.environ.get("DRY_RUN", "0") == "1"

DISCORD_API_BASE = "https://discord.com/api/v10"


def natural_key(text: str):
    return [int(tok) if tok.isdigit() else tok for tok in re.split(r"(\d+)", text)]


def now_tw() -> datetime:
    return datetime.now(TW_TZ)


def load_json(path: Path, default):
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return default


def save_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")


def load_questions_by_card() -> dict[str, dict]:
    raw = load_json(QUESTIONS_FILE, {"questions": []})
    items = raw.get("questions", []) if isinstance(raw, dict) else raw
    return {q["card_path"]: q for q in items if "card_path" in q}


def http_json(method: str, url: str, headers: dict, payload=None, timeout=30):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req_headers = {"User-Agent": "StudyQuizBot/1.0", **headers}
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


def register_round_on_worker(round_payload: dict):
    if DRY_RUN:
        print(f"[DRY_RUN] Register round -> {round_payload['round_id']} ({len(round_payload['questions'])} questions, pts={round_payload['points_per_question']})")
        return
    if not QUIZ_WORKER_URL or not QUIZ_ADMIN_SECRET:
        raise RuntimeError("缺少環境變數 QUIZ_WORKER_URL 或 QUIZ_ADMIN_SECRET")
    http_json(
        "POST",
        f"{QUIZ_WORKER_URL}/admin/register-round",
        headers={"Authorization": f"Bearer {QUIZ_ADMIN_SECRET}"},
        payload=round_payload,
    )


def fetch_leaderboard_from_worker(week_id: str) -> dict:
    if DRY_RUN:
        return {
            "week_id": week_id,
            "weekly": [
                {"userId": "1", "name": "測試讀者A", "score": 180, "answered": 12, "correct": 11, "streak": 7},
                {"userId": "2", "name": "測試讀者B", "score": 140, "answered": 10, "correct": 9, "streak": 4},
            ],
            "total": [
                {"userId": "1", "name": "測試讀者A", "score": 520, "answered": 40, "correct": 36, "streak": 7},
                {"userId": "2", "name": "測試讀者B", "score": 410, "answered": 35, "correct": 30, "streak": 4},
            ],
        }
    if not QUIZ_WORKER_URL or not QUIZ_ADMIN_SECRET:
        raise RuntimeError("缺少環境變數 QUIZ_WORKER_URL 或 QUIZ_ADMIN_SECRET")
    qs = urllib.parse.urlencode({"week_id": week_id})
    _, data = http_json(
        "GET",
        f"{QUIZ_WORKER_URL}/admin/leaderboard?{qs}",
        headers={"Authorization": f"Bearer {QUIZ_ADMIN_SECRET}"},
    )
    return data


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


def infer_fallback_today_cards(book_state: dict) -> list[str]:
    """若 state.json 尚未寫入 last_book_batch（例如首次手動測試），從 current_book 推算最近一批卡片。"""
    current_book = book_state.get("current_book", "")
    if not current_book:
        books = sorted([p for p in CARDS_DIR.iterdir() if p.is_dir()], key=lambda p: natural_key(p.name))
        if not books:
            return []
        current_book = books[0].name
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


def build_question_message(q: dict, round_id: str, index: int, total: int, is_weekend: bool, deadline_label: str) -> dict:
    pts = 20 if is_weekend else 10
    tag = "🏆 週末大挑戰（雙倍分數！）" if is_weekend else "📝 每日讀書小測驗"
    color = 0xf59e0b if is_weekend else 0x6366f1

    options_text = "\n".join(
        f"**{key}.** {q['options'][key]}" for key in ("A", "B", "C", "D")
    )

    embed = {
        "title": f"{tag}｜第 {index}／{total} 題",
        "description": f"{q['question']}\n\n{options_text}",
        "color": color,
        "footer": {
            "text": f"📚 {q['book']}｜{q.get('type', '實戰題')}｜答對 +{pts} 分｜截止：{deadline_label}｜全部答完即公布成績與解析（僅自己可見）"
        },
    }

    components = [
        {
            "type": 1,  # Action Row
            "components": [
                {
                    "type": 2,  # Button
                    "style": 1,  # Primary (Blurple)
                    "label": key,
                    "custom_id": f"quiz:{round_id}:{index}:{key}",
                }
                for key in ("A", "B", "C", "D")
            ],
        }
    ]

    return {"embeds": [embed], "components": components}


def run_daily():
    tw = now_tw()
    today_str = tw.strftime("%Y-%m-%d")
    week_id = tw.strftime("%G-W%V")

    book_state = load_json(STATE_FILE, {})
    quiz_state = load_json(QUIZ_STATE_FILE, {})
    q_map = load_questions_by_card()

    # 若跨週則重設每週已考紀錄
    if quiz_state.get("week_id") != week_id:
        quiz_state["week_id"] = week_id
        quiz_state["weekly_cards_quizzed"] = []
        quiz_state["weekly_cards_sent"] = []

    last_batch = book_state.get("last_book_batch") or {}
    today_cards = last_batch.get("cards", [])
    if not today_cards:
        today_cards = infer_fallback_today_cards(book_state)

    # 記錄本週已發過的卡片
    weekly_sent = list(quiz_state.get("weekly_cards_sent", []))
    for c in book_state.get("weekly_book_history", {}).get(week_id, []):
        if c not in weekly_sent:
            weekly_sent.append(c)
    for c in today_cards:
        if c not in weekly_sent:
            weekly_sent.append(c)

    # 從今日卡片中挑選有題庫的 3 題
    candidates = [c for c in today_cards if c in q_map]
    if not candidates:
        print("今日批次找不到對應題庫，略過發題。")
        return

    pick_n = min(3, len(candidates))
    chosen_cards = random.sample(candidates, pick_n)
    # 保持原本卡片順序閱讀感更自然
    chosen_cards.sort(key=lambda c: today_cards.index(c) if c in today_cards else 999)

    expires_at = int((tw + timedelta(hours=24)).timestamp() * 1000)
    deadline_label = (tw + timedelta(hours=24)).strftime("%m/%d %H:%M")

    # 發送開場小提示
    book_name = q_map[chosen_cards[0]]["book"]
    round_id = f"{tw.strftime('%Y%m%d')}_d_{int(time.time()) % 10000}"
    round_questions = []
    for i, card_path in enumerate(chosen_cards, 1):
        q = q_map[card_path]
        round_questions.append({
            "q_index": i,
            "id": q["id"],
            "book": q["book"],
            "card_title": q["card_title"],
            "answer": q["answer"],
            "explanation": q["explanation"],
            "action": q.get("action", ""),
        })

    register_round_on_worker({
        "round_id": round_id,
        "title": f"每日讀書小測驗（{today_str}）",
        "is_weekend": False,
        "points_per_question": 10,
        "quiz_date": today_str,
        "week_id": week_id,
        "expires_at": expires_at,
        "questions": round_questions,
    })

    post_discord_message({
        "content": (
            f"🦉 **晚安！每日讀書小測驗開考囉（{today_str}）**\n"
            f"今晚從今早連載的 **{book_name}** 抽出 **{pick_n} 題**！答對每題 **+10 分**，連續答題還有額外連勝加分 🔥\n"
            f"*(依序點擊下方 A/B/C/D 按鈕作答，**全部 {pick_n} 題答完會立刻跳出專屬成績單＋逐題解析**，24 小時內交卷都算分！)*"
        )
    })

    weekly_quizzed = list(quiz_state.get("weekly_cards_quizzed", []))
    for i, card_path in enumerate(chosen_cards, 1):
        q = q_map[card_path]
        msg = build_question_message(q, round_id, i, pick_n, False, deadline_label)
        post_discord_message(msg)
        if card_path not in weekly_quizzed:
            weekly_quizzed.append(card_path)
        if not DRY_RUN:
            time.sleep(0.6)

    quiz_state["week_id"] = week_id
    quiz_state["weekly_cards_sent"] = weekly_sent
    quiz_state["weekly_cards_quizzed"] = weekly_quizzed
    quiz_state["last_quiz_date"] = today_str
    if not DRY_RUN:
        save_json(QUIZ_STATE_FILE, quiz_state)
    print(f"已完成平日測驗發題：{pick_n} 題（{today_str}）")


def run_weekend():
    tw = now_tw()
    today_str = tw.strftime("%Y-%m-%d")
    week_id = tw.strftime("%G-W%V")

    book_state = load_json(STATE_FILE, {})
    quiz_state = load_json(QUIZ_STATE_FILE, {})
    q_map = load_questions_by_card()

    # 彙整本週發過的所有卡片
    weekly_sent = list(quiz_state.get("weekly_cards_sent", []))
    for c in book_state.get("weekly_book_history", {}).get(week_id, []):
        if c not in weekly_sent:
            weekly_sent.append(c)
    last_batch_cards = (book_state.get("last_book_batch") or {}).get("cards", [])
    for c in last_batch_cards:
        if c not in weekly_sent:
            weekly_sent.append(c)

    weekly_quizzed = set(quiz_state.get("weekly_cards_quizzed", []))

    # 1. 優先：本週發過且「還沒考過」的卡片（零重複！）
    unquizzed_week = [c for c in weekly_sent if c in q_map and c not in weekly_quizzed]
    # 2. 次選：本週發過的其他卡片
    quizzed_week = [c for c in weekly_sent if c in q_map and c in weekly_quizzed]
    # 3. 備案（例如剛上線第一週資料不足 6 張時）：從目前進行中書籍的卡片補齊
    all_valid = list(q_map.keys())

    chosen_cards = []
    for pool in (unquizzed_week, quizzed_week, all_valid):
        need = 6 - len(chosen_cards)
        if need <= 0:
            break
        remaining = [c for c in pool if c not in chosen_cards]
        if remaining:
            chosen_cards.extend(random.sample(remaining, min(need, len(remaining))))

    if not chosen_cards:
        print("題庫內尚無可用題目，略過週末大挑戰。")
        return

    # 週日 22:00 台灣時間截止（若手動於 22:00 後測試則給予 2 小時作答視窗）
    deadline_dt = tw.replace(hour=22, minute=0, second=0, microsecond=0)
    if deadline_dt <= tw:
        deadline_dt = tw + timedelta(hours=2)
    expires_at = int(deadline_dt.timestamp() * 1000)
    deadline_label = deadline_dt.strftime("%m/%d %H:%M")

    round_id = f"{tw.strftime('%Y%m%d')}_w_{int(time.time()) % 10000}"
    round_questions = []
    for i, card_path in enumerate(chosen_cards, 1):
        q = q_map[card_path]
        round_questions.append({
            "q_index": i,
            "id": q["id"],
            "book": q["book"],
            "card_title": q["card_title"],
            "answer": q["answer"],
            "explanation": q["explanation"],
            "action": q.get("action", ""),
        })

    register_round_on_worker({
        "round_id": round_id,
        "title": f"週末大挑戰（{week_id}）",
        "is_weekend": True,
        "points_per_question": 20,
        "quiz_date": today_str,
        "week_id": week_id,
        "expires_at": expires_at,
        "questions": round_questions,
    })

    post_discord_message({
        "content": (
            f"🏆 **週末大挑戰開跑啦！（{week_id}｜雙倍分數！）**\n"
            f"今晚精選本週還沒考過的 **{len(chosen_cards)} 題** 實戰驗收！每題答對 **+20 分** ⚡\n"
            f"⏰ 請在 **今晚 {deadline_dt.strftime('%H:%M')}** 榜單結算前完成全部 **{len(chosen_cards)} 題**（答完最後一題立刻公布完整成績單與每題解析！）"
        )
    })

    for i, card_path in enumerate(chosen_cards, 1):
        q = q_map[card_path]
        msg = build_question_message(q, round_id, i, len(chosen_cards), True, deadline_label)
        post_discord_message(msg)
        if not DRY_RUN:
            time.sleep(0.6)

    quiz_state["week_id"] = week_id
    quiz_state["weekly_cards_sent"] = weekly_sent
    quiz_state["weekly_cards_quizzed"] = list(weekly_quizzed.union(chosen_cards))
    quiz_state["last_quiz_date"] = today_str
    if not DRY_RUN:
        save_json(QUIZ_STATE_FILE, quiz_state)
    print(f"已完成週末大挑戰發題：{len(chosen_cards)} 題（{week_id}）")


def format_rank_lines(entries: list[dict], limit: int = 10) -> str:
    if not entries:
        return "本週尚無人作答，下週一起來挑戰吧！"
    medals = ["🥇", "🥈", "🥉"]
    lines = []
    for idx, item in enumerate(entries[:limit]):
        prefix = medals[idx] if idx < 3 else f"`{idx + 1}.`"
        answered = item.get("answered", 0)
        correct = item.get("correct", 0)
        rate = round((correct / answered) * 100) if answered else 0
        streak = item.get("streak", 0)
        streak_str = f"｜🔥{streak}天" if streak else ""
        badges = item.get("badge_count", 0)
        badge_str = f"｜🏅{badges}" if badges else ""
        lines.append(f"{prefix} **{item['name']}** — **{item['score']} 分**（正確率 {rate}%{streak_str}{badge_str}）")
    return "\n".join(lines)


def run_summary():
    tw = now_tw()
    week_id = tw.strftime("%G-W%V")
    data = fetch_leaderboard_from_worker(week_id)
    weekly = data.get("weekly", [])
    total = data.get("total", [])

    if weekly:
        champ = weekly[0]
        champ_banner = f"🎉 恭喜 **{champ['name']}** 以 **{champ['score']} 分** 奪下本週（{week_id}）讀書測驗冠軍！！"
    else:
        champ_banner = f"📅 本週（{week_id}）測驗結算完畢！下週一晚上 20:00 準時開新局！"

    embed = {
        "title": f"🏆 每週結算榜單公布（{week_id}）",
        "description": champ_banner,
        "color": 0xf59e0b,
        "fields": [
            {
                "name": "🥇 本週排行榜 Top 10",
                "value": format_rank_lines(weekly, 10),
                "inline": False,
            },
            {
                "name": "🌟 歷史總積分榜 Top 10",
                "value": format_rank_lines(total, 10),
                "inline": False,
            },
        ],
        "footer": {
            "text": "週榜將於明天起自動歸零重新起跑，人人都有機會拿冠軍！隨時輸入 /rank 或 /me 查看戰績"
        },
    }

    post_discord_message({"embeds": [embed]})
    print(f"已公布 {week_id} 週榜與總榜！")


def run_sync_questions():
    raw = load_json(QUESTIONS_FILE, {"questions": []})
    questions = raw.get("questions", []) if isinstance(raw, dict) else raw
    if not questions:
        raise RuntimeError("quiz/questions.json 內無任何題目可同步")
    compact = [
        {
            "id": q["id"],
            "book": q["book"],
            "card_title": q["card_title"],
            "type": q.get("type", "實戰題"),
            "question": q["question"],
            "options": q["options"],
            "answer": q["answer"],
            "explanation": q["explanation"],
            "action": q.get("action", ""),
        }
        for q in questions
    ]
    if DRY_RUN:
        print(f"[DRY_RUN] Sync {len(compact)} questions to Cloudflare KV")
        return
    if not QUIZ_WORKER_URL or not QUIZ_ADMIN_SECRET:
        raise RuntimeError("缺少環境變數 QUIZ_WORKER_URL 或 QUIZ_ADMIN_SECRET")
    status, resp = http_json(
        "POST",
        f"{QUIZ_WORKER_URL}/admin/sync-questions",
        headers={"Authorization": f"Bearer {QUIZ_ADMIN_SECRET}"},
        payload={"questions": compact},
    )
    print(f"題庫同步到 Cloudflare KV 成功！（HTTP {status}，共 {resp.get('synced', len(compact))} 題）")


def run_register_commands():
    if not DRY_RUN and (not DISCORD_BOT_TOKEN or not DISCORD_APP_ID):
        raise RuntimeError("缺少環境變數 DISCORD_BOT_TOKEN 或 DISCORD_APP_ID")

    raw = load_json(QUESTIONS_FILE, {"questions": []})
    questions = raw.get("questions", []) if isinstance(raw, dict) else raw
    books = sorted({q["book"] for q in questions if q.get("book")})[:25]
    book_choices = [{"name": b, "value": b} for b in books]

    commands = [
        {
            "name": "rank",
            "description": "查看本週讀書測驗排行榜與歷史總積分榜 Top 10",
            "type": 1,
        },
        {
            "name": "me",
            "description": "查看自己的積分、正確率、連勝、錯題數、決鬥戰績與成就徽章（僅自己可見）",
            "type": 1,
        },
        {
            "name": "practice",
            "description": "隨時單人私密刷 3 題複習（可指定書名，不影響週榜公平）",
            "type": 1,
            "options": [
                {
                    "name": "book",
                    "description": "指定要複習的書籍（留空則從全部書籍隨機抽題）",
                    "type": 3,
                    "required": False,
                    "choices": book_choices,
                }
            ],
        },
        {
            "name": "wrong",
            "description": "從個人錯題本抽 3 題私密重考（連續答對 2 次即畢業移出錯題本！）",
            "type": 1,
        },
        {
            "name": "duel",
            "description": "向群組朋友發起 3 題讀書 PK 決鬥（考相同 3 題，同分比速度！）",
            "type": 1,
            "options": [
                {
                    "name": "opponent",
                    "description": "選擇你要挑戰的群組朋友",
                    "type": 6,
                    "required": True,
                },
                {
                    "name": "book",
                    "description": "指定決鬥書籍（留空則全書庫隨機抽 3 題）",
                    "type": 3,
                    "required": False,
                    "choices": book_choices,
                },
            ],
        },
    ]
    if DRY_RUN:
        print("[DRY_RUN] Register slash commands:", json.dumps(commands, ensure_ascii=False, indent=2))
        return
    status, resp = http_json(
        "PUT",
        f"{DISCORD_API_BASE}/applications/{DISCORD_APP_ID}/commands",
        headers={"Authorization": f"Bot {DISCORD_BOT_TOKEN}"},
        payload=commands,
    )
    print(f"Slash commands 註冊成功！（HTTP {status}，共 {len(resp)} 個指令）")


def main():
    valid_modes = ("daily", "weekend", "summary", "register-commands", "sync-questions")
    if len(sys.argv) < 2 or sys.argv[1] not in valid_modes:
        print(f"用法：python3 scripts/send_quiz.py [{'|'.join(valid_modes)}]")
        sys.exit(1)
    mode = sys.argv[1]
    if mode == "daily":
        run_daily()
    elif mode == "weekend":
        run_weekend()
    elif mode == "summary":
        run_summary()
    elif mode == "register-commands":
        run_register_commands()
    elif mode == "sync-questions":
        run_sync_questions()


if __name__ == "__main__":
    main()
