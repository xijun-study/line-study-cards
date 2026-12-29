#!/usr/bin/env python3
"""
LINE + Discord 自動發卡腳本（透過 GitHub Actions 定時執行）
模式：
  python3 scripts/send_cards.py book    -> 每天早上 07:00 照順序發送同一本書的下一批（最多 4 張）
  python3 scripts/send_cards.py random  -> 每天傍晚 17:30 隨機抽 4 張複習，保證全體跑完一輪再重複
支援同時發送到 LINE 與 Discord（Discord 4 張圖會自動合併成同一則 2x2 拼貼，且可分成兩個頻道）。
"""
import json
import os
import random
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CARDS_DIR = ROOT / "cards"
QUOTES_FILE = ROOT / "quotes.json"
THEMES_FILE = ROOT / "themes.json"
STATE_FILE = ROOT / "state.json"

REPO_OWNER = os.environ.get("GITHUB_REPOSITORY", "xijun-study/line-study-cards")
BRANCH = os.environ.get("GITHUB_REF_NAME", "main")

ENABLE_LINE = os.environ.get("ENABLE_LINE", "true").strip().lower() not in ("0", "false", "no", "off")
LINE_TOKEN = os.environ.get("LINE_CHANNEL_ACCESS_TOKEN", "").strip()
LINE_USER_ID = os.environ.get("LINE_USER_ID", "").strip()
SEND_MODE = os.environ.get("SEND_MODE", "broadcast").strip().lower()

DISCORD_BOOK_WEBHOOK = os.environ.get("DISCORD_BOOK_WEBHOOK_URL", "").strip()
DISCORD_RANDOM_WEBHOOK = os.environ.get("DISCORD_RANDOM_WEBHOOK_URL", "").strip()
DISCORD_QUOTES_WEBHOOK = os.environ.get("DISCORD_QUOTES_WEBHOOK_URL", "").strip()

DRY_RUN = os.environ.get("DRY_RUN", "0") == "1"
FORCE_WEEKEND_THEME = os.environ.get("FORCE_WEEKEND_THEME", "").strip().lower()
# 可設為 "true"/"1" 強制跑週末特輯，或 "false"/"0" 強制跑平日版，留空則依台北時間週六日自動切換


def natural_key(text: str):
    return [int(tok) if tok.isdigit() else tok for tok in re.split(r"(\d+)", text)]


def load_state() -> dict:
    if STATE_FILE.exists():
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            state = json.load(f)
    else:
        state = {}
    state.setdefault("current_book", "")
    state.setdefault("next_batch_index", 0)
    state.setdefault("completed_books", [])
    state.setdefault("book_queue", [])
    state.setdefault("recent_random", [])
    state.setdefault("review_round", 1)
    state.setdefault("recent_quotes", [])
    state.setdefault("quotes_round", 1)
    return state


def save_state(state: dict):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
        f.write("\n")


def raw_url(file_path: Path) -> str:
    rel = file_path.relative_to(ROOT).as_posix()
    encoded = urllib.parse.quote(rel, safe="/")
    return f"https://raw.githubusercontent.com/{REPO_OWNER}/{BRANCH}/{encoded}"


def list_books() -> list[Path]:
    if not CARDS_DIR.exists():
        return []
    books = [p for p in CARDS_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")]
    books.sort(key=lambda p: natural_key(p.name))
    return books


def list_batches(book_dir: Path) -> list[Path]:
    batches = [p for p in book_dir.iterdir() if p.is_dir() and not p.name.startswith(".")]
    batches.sort(key=lambda p: natural_key(p.name))
    return batches


def list_pngs(directory: Path) -> list[Path]:
    pngs = [p for p in directory.iterdir() if p.is_file() and p.suffix.lower() == ".png"]
    pngs.sort(key=lambda p: natural_key(p.name))
    return pngs


def clean_book_name(folder_name: str) -> str:
    return re.sub(r"_完整長圖$", "", folder_name)


def count_remaining_batches_after_today(books: list[Path], completed: set[str], current_book: str, current_idx: int) -> int:
    total_left = 0
    for b in books:
        if b.name in completed:
            continue
        batches = list_batches(b)
        if b.name == current_book:
            total_left += max(0, len(batches) - (current_idx + 1))
        else:
            total_left += len(batches)
    return total_left


def push_line_messages(messages: list[dict]):
    if not ENABLE_LINE:
        print("LINE 發送已關閉（ENABLE_LINE=false），略過 LINE。")
        return

    if SEND_MODE == "broadcast":
        api_url = "https://api.line.me/v2/bot/message/broadcast"
        body_obj = {"messages": messages}
    else:
        api_url = "https://api.line.me/v2/bot/message/push"
        body_obj = {"to": LINE_USER_ID or "<USER_ID>", "messages": messages}

    if DRY_RUN:
        print(f"=== DRY RUN LINE ({SEND_MODE}) -> {api_url} ===")
        print(json.dumps(body_obj, ensure_ascii=False, indent=2))
        return

    if not LINE_TOKEN:
        print("未設定 LINE_CHANNEL_ACCESS_TOKEN，略過 LINE。")
        return
    if SEND_MODE != "broadcast" and not LINE_USER_ID:
        raise RuntimeError("缺少環境變數 LINE_USER_ID，請檢查 GitHub Secrets 設定。")

    payload = json.dumps(body_obj).encode("utf-8")
    req = urllib.request.Request(
        api_url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {LINE_TOKEN}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            print(f"LINE {SEND_MODE} 成功！HTTP {resp.status}")
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"LINE {SEND_MODE} 失敗（HTTP {e.code}）：{err_body}") from e


def push_discord_webhook(webhook_url: str, content: str, image_paths: list[Path]):
    if not webhook_url:
        print("未設定對應的 Discord Webhook URL，略過 Discord。")
        return

    if DRY_RUN:
        print(f"=== DRY RUN DISCORD -> {webhook_url[:40]}... ===")
        print(f"content:\n{content}")
        print(f"attachments ({len(image_paths)}): {[p.name for p in image_paths]}")
        return

    boundary = f"----AntigravityBoundary{uuid.uuid4().hex}"
    body = bytearray()

    payload_json = json.dumps({"content": content}, ensure_ascii=False).encode("utf-8")
    body.extend(f"--{boundary}\r\n".encode("utf-8"))
    body.extend(b'Content-Disposition: form-data; name="payload_json"\r\n')
    body.extend(b"Content-Type: application/json; charset=utf-8\r\n\r\n")
    body.extend(payload_json)
    body.extend(b"\r\n")

    for i, img in enumerate(image_paths):
        safe_filename = f"card_{i + 1:02d}.png"
        body.extend(f"--{boundary}\r\n".encode("utf-8"))
        body.extend(
            f'Content-Disposition: form-data; name="files[{i}]"; filename="{safe_filename}"\r\n'.encode("utf-8")
        )
        body.extend(b"Content-Type: image/png\r\n\r\n")
        body.extend(img.read_bytes())
        body.extend(b"\r\n")

    body.extend(f"--{boundary}--\r\n".encode("utf-8"))

    req = urllib.request.Request(
        webhook_url,
        data=bytes(body),
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": "StudyCardsBot/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            print(f"Discord Webhook 發送成功！HTTP {resp.status}")
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Discord Webhook 發送失敗（HTTP {e.code}）：{err_body}") from e


def dispatch_all(mode: str, header: str, image_paths: list[Path]):
    line_messages = [{"type": "text", "text": header}]
    for img in image_paths:
        url = raw_url(img)
        line_messages.append({
            "type": "image",
            "originalContentUrl": url,
            "previewImageUrl": url,
        })
    push_line_messages(line_messages)

    webhook = DISCORD_BOOK_WEBHOOK if mode == "book" else DISCORD_RANDOM_WEBHOOK
    push_discord_webhook(webhook, header, image_paths)


def run_book_mode():
    state = load_state()
    books = list_books()
    if not books:
        print("cards/ 目錄內尚無任何書籍資料夾，略過發送（不消耗額度）。")
        return

    book_names = [b.name for b in books]
    completed = set(state.get("completed_books", []))
    current_book = state.get("current_book", "")

    # 若目前書籍不存在，或已經完成，優先依照 book_queue 順序挑選下一本未完成的書
    if not current_book or current_book not in book_names or current_book in completed:
        queue = [name for name in state.get("book_queue", []) if name in book_names and name not in completed]
        remaining_books = [name for name in book_names if name not in completed and name not in queue]
        next_books = queue + remaining_books
        if not next_books:
            print("所有書籍皆已連載完畢，靜默等待新書同步（0 額度消耗）。")
            return
        current_book = next_books[0]
        state["current_book"] = current_book
        paused = state.get("paused_books") or {}
        state["next_batch_index"] = int(paused.pop(current_book, 0))
        if paused:
            state["paused_books"] = paused
        elif "paused_books" in state:
            del state["paused_books"]
        state["book_queue"] = [name for name in state.get("book_queue", []) if name != current_book]

    book_dir = CARDS_DIR / current_book
    batches = list_batches(book_dir)
    if not batches:
        print(f"書籍資料夾 {current_book} 裡找不到批次資料夾。")
        return

    idx = int(state.get("next_batch_index", 0))
    if idx >= len(batches):
        completed.add(current_book)
        state["completed_books"] = sorted(completed, key=natural_key)
        state["current_book"] = ""
        state["next_batch_index"] = 0
        save_state(state)
        run_book_mode()
        return

    batch_dir = batches[idx]
    pngs = list_pngs(batch_dir)[:4]
    if not pngs:
        print(f"批次資料夾 {batch_dir} 內無 PNG 圖片，跳過至下一批。")
        state["next_batch_index"] = idx + 1
        save_state(state)
        return

    display_book = clean_book_name(current_book)
    remaining_after_today = count_remaining_batches_after_today(books, completed, current_book, idx)

    reminder = ""
    if remaining_after_today == 0:
        reminder = "\n\n⚠️ 提醒：今天是雲端最後 1 批新書！記得轉新書上傳，否則明天起早上 07:00 會自動暫停（不浪費額度）。"
    elif remaining_after_today <= 2:
        reminder = f"\n\n⚠️ 提醒：雲端新書庫存只剩最後 {remaining_after_today} 天份，記得找時間轉新書上傳喔！"

    header = (
        f"📚 今日連載｜{display_book}\n"
        f"進度：{batch_dir.name}（第 {idx + 1}／{len(batches)} 批，共 {len(pngs)} 張）\n"
        f"早安！一起吸收今天的 {len(pngs)} 張卡片吧 ✨"
        f"{reminder}"
    )
    dispatch_all("book", header, pngs)

    tw_now = datetime.now(timezone(timedelta(hours=8)))
    sent_rel_paths = [p.relative_to(ROOT).as_posix() for p in pngs]
    week_id = tw_now.strftime("%G-W%V")
    state["last_book_batch"] = {
        "date": tw_now.strftime("%Y-%m-%d"),
        "week_id": week_id,
        "book": current_book,
        "batch": batch_dir.name,
        "cards": sent_rel_paths,
    }
    weekly_history = state.get("weekly_book_history", {})
    week_cards = weekly_history.get(week_id, [])
    for rp in sent_rel_paths:
        if rp not in week_cards:
            week_cards.append(rp)
    weekly_history[week_id] = week_cards
    if len(weekly_history) > 4:
        for old_w in sorted(weekly_history.keys())[:-4]:
            del weekly_history[old_w]
    state["weekly_book_history"] = weekly_history

    if idx + 1 >= len(batches):
        completed.add(current_book)
        state["completed_books"] = sorted(completed, key=natural_key)
        state["current_book"] = ""
        state["next_batch_index"] = 0
    else:
        state["next_batch_index"] = idx + 1
    save_state(state)
    print(f"已發送 {display_book} - {batch_dir.name}（{len(pngs)} 張），剩餘庫存 {remaining_after_today} 批")


def run_random_mode():
    state = load_state()
    if not CARDS_DIR.exists():
        print("cards/ 目錄不存在，略過隨機複習。")
        return

    all_pngs = sorted(
        [p for p in CARDS_DIR.rglob("*.png") if p.is_file()],
        key=lambda p: natural_key(p.as_posix()),
    )
    if not all_pngs:
        print("cards/ 目錄內尚無任何 PNG 卡片。")
        return

    total_cards = len(all_pngs)
    pick_count = min(4, total_cards)
    recent = set(state.get("recent_random", []))
    review_round = int(state.get("review_round", 1))

    unseen = [p for p in all_pngs if p.relative_to(ROOT).as_posix() not in recent]

    if len(unseen) >= pick_count:
        chosen = random.sample(unseen, pick_count)
        for img in chosen:
            recent.add(img.relative_to(ROOT).as_posix())
        round_note = f"第 {review_round} 輪（{len(recent)}／{total_cards} 張）"
        if len(recent) >= total_cards:
            recent = set()
            review_round += 1
            round_note += " 🎉 本輪全部複習完畢，明天進入下一輪！"
    else:
        chosen = list(unseen)
        random.shuffle(chosen)
        review_round += 1
        need_more = pick_count - len(chosen)
        already_picked = {p.relative_to(ROOT).as_posix() for p in chosen}
        fresh_pool = [p for p in all_pngs if p.relative_to(ROOT).as_posix() not in already_picked]
        extra = random.sample(fresh_pool, min(need_more, len(fresh_pool)))
        chosen.extend(extra)
        recent = {img.relative_to(ROOT).as_posix() for img in extra}
        round_note = f"進入第 {review_round} 輪（{len(recent)}／{total_cards} 張）"

    book_summary = []
    for i, img in enumerate(chosen, 1):
        rel_parts = img.relative_to(CARDS_DIR).parts
        bname = clean_book_name(rel_parts[0]) if rel_parts else "讀書筆記"
        cname = re.sub(r"^\d+_", "", img.stem)
        book_summary.append(f"{i}. {bname}｜{cname}")

    header = f"🧠 晚餐複習時間｜{round_note}\n" + "\n".join(book_summary)
    dispatch_all("random", header, chosen)

    state["recent_random"] = sorted(recent)
    state["review_round"] = review_round
    save_state(state)
    print(f"已隨機發送 {len(chosen)} 張複習卡片（{round_note}）。")


def push_discord_embeds(webhook_url: str, content: str, embeds: list[dict]):
    if not webhook_url:
        print("未設定 DISCORD_QUOTES_WEBHOOK_URL，略過 Discord 原文精選。")
        return

    body_obj = {"content": content, "embeds": embeds}
    if DRY_RUN:
        print(f"=== DRY RUN DISCORD EMBEDS -> {webhook_url[:40]}... ===")
        print(json.dumps(body_obj, ensure_ascii=False, indent=2))
        return

    payload = json.dumps(body_obj, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        webhook_url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "StudyCardsBot/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            print(f"Discord 原文精選 Embed 發送成功！HTTP {resp.status}")
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Discord 原文精選發送失敗（HTTP {e.code}）：{err_body}") from e


def run_weekend_theme_mode(state: dict, all_quotes: list[dict]) -> bool:
    """週末跨書主題特輯（每週六、日自動觸發，不消耗平日輪播進度）"""
    if not THEMES_FILE.exists():
        return False
    themes = json.loads(THEMES_FILE.read_text(encoding="utf-8"))
    if not themes:
        return False

    quote_map = {q["id"]: q for q in all_quotes}
    total_themes = len(themes)
    recent_themes = set(state.get("recent_themes", []))
    themes_round = int(state.get("themes_round", 1))

    unseen = [t for t in themes if t["id"] not in recent_themes]
    if not unseen:
        recent_themes = set()
        themes_round += 1
        unseen = list(themes)

    theme = unseen[0]
    recent_themes.add(theme["id"])
    round_note = f"第 {themes_round} 輪（{len(recent_themes)}／{total_themes} 檔）"
    if len(recent_themes) >= total_themes:
        recent_themes = set()
        themes_round += 1
        round_note += " 🎉 本輪特輯全部播畢，下週末進入新一輪！"

    cat_style = {
        "認知破局": ("🔍 認知破局", 0xD4A373),
        "故事比喻": ("🎭 故事比喻", 0xC68B59),
        "人生哲學": ("🌿 人生哲學", 0x4A7C59),
    }

    embeds = []
    for qid in theme.get("quote_ids", []):
        q = quote_map.get(qid)
        if not q:
            continue
        badge, color = cat_style.get(q.get("category", ""), ("📖 原文精選", 0x8C6D46))
        embeds.append({
            "title": f"{badge}｜{q['book']}・{q['topic']}",
            "description": q["text"],
            "color": color,
            "footer": {"text": f"出處：{q['source']}"},
        })

    if not embeds:
        return False

    # 第 5 張卡片：跨書碰撞總結 + 一句碰撞結論（純知識碰撞，不設問答）
    takeaway = theme.get("takeaway") or theme.get("question", "")
    summary_desc = f"{theme['synthesis']}\n\n{takeaway}".strip()
    embeds.append({
        "title": f"🧠 跨書碰撞總結｜{theme['title']}",
        "description": summary_desc,
        "color": 0x6C5CE7,
        "footer": {"text": "週末跨書主題特輯｜把不同作者的底層心法串成一張知識網"},
    })

    header = (
        f"⚡ **週末跨書主題特輯｜{theme['title']}**（{round_note}）\n"
        f"> {theme['subtitle']}"
    )
    push_discord_embeds(DISCORD_QUOTES_WEBHOOK, header, embeds)

    state["recent_themes"] = sorted(recent_themes)
    state["themes_round"] = themes_round
    save_state(state)
    print(f"已發送週末跨書主題特輯：{theme['title']}（{round_note}）。")
    return True


def run_quotes_mode():
    state = load_state()
    if not QUOTES_FILE.exists():
        print("找不到 quotes.json，略過原文精選。")
        return

    all_quotes = json.loads(QUOTES_FILE.read_text(encoding="utf-8"))
    if not all_quotes:
        print("quotes.json 內無原文段落。")
        return

    tw_now = datetime.now(timezone(timedelta(hours=8)))
    is_weekend = tw_now.weekday() in (5, 6)  # 5=週六, 6=週日
    if FORCE_WEEKEND_THEME in ("1", "true", "yes", "on"):
        is_weekend = True
    elif FORCE_WEEKEND_THEME in ("0", "false", "no", "off"):
        is_weekend = False

    if is_weekend and run_weekend_theme_mode(state, all_quotes):
        return

    total_quotes = len(all_quotes)
    pick_count = min(4, total_quotes)
    recent = set(state.get("recent_quotes", []))
    quotes_round = int(state.get("quotes_round", 1))

    unseen = [q for q in all_quotes if q["id"] not in recent]

    def pick_balanced(pool: list[dict], k: int) -> list[dict]:
        """黃金混搭：優先從 認知破局 / 故事比喻 / 人生哲學 各挑 1 段，剩餘隨機補齊"""
        target_cats = ["認知破局", "故事比喻", "人生哲學"]
        picked = []
        picked_ids = set()
        for cat in target_cats:
            if len(picked) >= k:
                break
            cat_pool = [q for q in pool if q.get("category") == cat and q["id"] not in picked_ids]
            if cat_pool:
                item = random.choice(cat_pool)
                picked.append(item)
                picked_ids.add(item["id"])
        rest = [q for q in pool if q["id"] not in picked_ids]
        if len(picked) < k and rest:
            picked.extend(random.sample(rest, min(k - len(picked), len(rest))))
        random.shuffle(picked)
        return picked

    if len(unseen) >= pick_count:
        chosen = pick_balanced(unseen, pick_count)
        for q in chosen:
            recent.add(q["id"])
        round_note = f"第 {quotes_round} 輪（{len(recent)}／{total_quotes} 段）"
        if len(recent) >= total_quotes:
            recent = set()
            quotes_round += 1
            round_note += " 🎉 本輪全部讀完，明天進入下一輪！"
    else:
        chosen = list(unseen)
        random.shuffle(chosen)
        quotes_round += 1
        need_more = pick_count - len(chosen)
        picked_ids = {q["id"] for q in chosen}
        fresh_pool = [q for q in all_quotes if q["id"] not in picked_ids]
        extra = pick_balanced(fresh_pool, need_more)
        chosen.extend(extra)
        recent = {q["id"] for q in extra}
        round_note = f"進入第 {quotes_round} 輪（{len(recent)}／{total_quotes} 段）"

    cat_style = {
        "認知破局": ("🔍 認知破局", 0xD4A373),
        "故事比喻": ("🎭 故事比喻", 0xC68B59),
        "人生哲學": ("🌿 人生哲學", 0x4A7C59),
    }
    embeds = []
    for q in chosen:
        badge, color = cat_style.get(q.get("category", ""), ("📖 原文精選", 0x8C6D46))
        embed = {
            "title": f"{badge}｜{q['book']}・{q['topic']}",
            "description": q["text"],
            "color": color,
            "footer": {"text": f"出處：{q['source']}"},
        }
        cross_link = (q.get("cross_link") or "").strip()
        if cross_link:
            embed["fields"] = [
                {
                    "name": "🔗 跨書聯想",
                    "value": cross_link,
                    "inline": False,
                }
            ]
        embeds.append(embed)

    header = f"✨ **午休原文精選｜今日 {len(chosen)} 段好句**（{round_note}）"
    push_discord_embeds(DISCORD_QUOTES_WEBHOOK, header, embeds)

    state["recent_quotes"] = sorted(recent)
    state["quotes_round"] = quotes_round
    save_state(state)
    print(f"已發送 {len(chosen)} 段原文精選（{round_note}）。")


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("book", "random", "quotes"):
        print("用法：python3 scripts/send_cards.py [book|random|quotes]")
        sys.exit(1)
    mode = sys.argv[1]
    if mode == "book":
        run_book_mode()
    elif mode == "random":
        run_random_mode()
    else:
        run_quotes_mode()


if __name__ == "__main__":
    main()
