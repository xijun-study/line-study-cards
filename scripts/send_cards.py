#!/usr/bin/env python3
"""
LINE 自動發卡腳本（透過 GitHub Actions 定時執行）
模式：
  python3 scripts/send_cards.py book    -> 每天早上 07:00 照順序發送同一本書的下一批（最多 4 張）
  python3 scripts/send_cards.py random  -> 每天傍晚 17:30 從全部卡片隨機抽 4 張複習
"""
import json
import os
import random
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CARDS_DIR = ROOT / "cards"
STATE_FILE = ROOT / "state.json"

REPO_OWNER = os.environ.get("GITHUB_REPOSITORY", "xijun-study/line-study-cards")
BRANCH = os.environ.get("GITHUB_REF_NAME", "main")
LINE_TOKEN = os.environ.get("LINE_CHANNEL_ACCESS_TOKEN", "").strip()
LINE_USER_ID = os.environ.get("LINE_USER_ID", "").strip()
SEND_MODE = os.environ.get("SEND_MODE", "broadcast").strip().lower()
DRY_RUN = os.environ.get("DRY_RUN", "0") == "1"


def natural_key(text: str):
    return [int(tok) if tok.isdigit() else tok for tok in re.split(r"(\d+)", text)]


def load_state() -> dict:
    if STATE_FILE.exists():
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    return {
        "current_book": "",
        "next_batch_index": 0,
        "completed_books": [],
        "notified_all_done": False,
        "recent_random": [],
    }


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


def push_line_messages(messages: list[dict]):
    if SEND_MODE == "broadcast":
        api_url = "https://api.line.me/v2/bot/message/broadcast"
        body_obj = {"messages": messages}
    else:
        api_url = "https://api.line.me/v2/bot/message/push"
        body_obj = {"to": LINE_USER_ID or "<USER_ID>", "messages": messages}

    if DRY_RUN:
        print(f"=== DRY RUN ({SEND_MODE}) PAYLOAD -> {api_url} ===")
        print(json.dumps(body_obj, ensure_ascii=False, indent=2))
        return

    if not LINE_TOKEN:
        raise RuntimeError("缺少環境變數 LINE_CHANNEL_ACCESS_TOKEN，請檢查 GitHub Secrets 設定。")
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


def run_book_mode():
    state = load_state()
    books = list_books()
    if not books:
        print("cards/ 目錄內尚無任何書籍資料夾，略過發送。")
        return

    book_names = [b.name for b in books]
    completed = set(state.get("completed_books", []))
    current_book = state.get("current_book", "")

    # 若目前書籍不存在，或已經完成，挑選下一本未完成的書
    if not current_book or current_book not in book_names or current_book in completed:
        next_books = [name for name in book_names if name not in completed]
        if not next_books:
            if not state.get("notified_all_done", False):
                push_line_messages([
                    {
                        "type": "text",
                        "text": "🎉 目前雲端裡的所有書籍批次都已連載完畢！\n等你轉出新書並同步上來，每天早上 07:00 就會自動接著發送喔～",
                    }
                ])
                state["notified_all_done"] = True
                save_state(state)
            else:
                print("所有書籍皆已發完，等待新書同步。")
            return
        current_book = next_books[0]
        state["current_book"] = current_book
        state["next_batch_index"] = 0
        state["notified_all_done"] = False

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
        # 遞迴檢查是否有下一本新書可接續發送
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
    header = (
        f"📚 今日連載｜{display_book}\n"
        f"進度：{batch_dir.name}（第 {idx + 1}／{len(batches)} 批，共 {len(pngs)} 張）\n"
        f"早安！一起吸收今天的 4 張卡片吧 ✨"
    )
    messages = [{"type": "text", "text": header}]
    for img in pngs:
        url = raw_url(img)
        messages.append({
            "type": "image",
            "originalContentUrl": url,
            "previewImageUrl": url,
        })

    push_line_messages(messages)

    # 更新進度
    if idx + 1 >= len(batches):
        completed.add(current_book)
        state["completed_books"] = sorted(completed, key=natural_key)
        state["current_book"] = ""
        state["next_batch_index"] = 0
    else:
        state["next_batch_index"] = idx + 1
    state["notified_all_done"] = False
    save_state(state)
    print(f"已發送 {display_book} - {batch_dir.name}（{len(pngs)} 張）")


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

    recent = set(state.get("recent_random", []))
    candidates = [p for p in all_pngs if p.relative_to(ROOT).as_posix() not in recent]

    # 如果還沒抽過的卡片不足 4 張，就重置記錄重新一輪（避免沒卡可抽）
    if len(candidates) < min(4, len(all_pngs)):
        recent = set()
        candidates = list(all_pngs)

    pick_count = min(4, len(candidates))
    chosen = random.sample(candidates, pick_count)

    # 整理來源書名清單
    book_summary = []
    for i, img in enumerate(chosen, 1):
        rel_parts = img.relative_to(CARDS_DIR).parts
        bname = clean_book_name(rel_parts[0]) if rel_parts else "讀書筆記"
        cname = re.sub(r"^\d+_", "", img.stem)
        book_summary.append(f"{i}. {bname}｜{cname}")

    header = "🧠 晚餐複習時間｜今日隨機 4 張卡片\n" + "\n".join(book_summary)
    messages = [{"type": "text", "text": header}]
    for img in chosen:
        url = raw_url(img)
        messages.append({
            "type": "image",
            "originalContentUrl": url,
            "previewImageUrl": url,
        })

    push_line_messages(messages)

    for img in chosen:
        recent.add(img.relative_to(ROOT).as_posix())
    state["recent_random"] = sorted(recent)
    save_state(state)
    print(f"已隨機發送 {len(chosen)} 張複習卡片。")


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("book", "random"):
        print("用法：python3 scripts/send_cards.py [book|random]")
        sys.exit(1)
    mode = sys.argv[1]
    if mode == "book":
        run_book_mode()
    else:
        run_random_mode()


if __name__ == "__main__":
    main()
