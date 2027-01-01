/**
 * Discord 讀書卡片小測驗＋遊戲化排行榜 Cloudflare Worker v3.0
 *
 * 功能：
 *   - 每日測驗 & 週末大挑戰（交卷制：全部答完一次公布完整成績單與逐題解析）
 *   - /rank  : 本週排行榜 & 歷史總積分榜 Top 10（附徽章數與連勝）
 *   - /me    : 個人戰績、連勝、錯題數、決鬥勝敗、已解鎖成就徽章（私密）
 *   - /practice [book] : 隨時單人刷題 3 題（私密原地翻頁，不影響週榜）
 *   - /wrong           : 個人錯題本重考（連續答對 2 次移出錯題本，私密原地翻頁）
 *   - /duel @user [book] : 雙人 PK 決鬥（公開戰帖＋雙方私密作答同 3 題，同分比速度）
 *   - GET / 或 /board    : 免費專屬網頁儀表板（即時榜單、各書正確率、全群魔王題 Top 5 防暴雷）
 *
 * 綁定需求：
 *   KV Namespace: QUIZ_KV
 *   Secrets: DISCORD_PUBLIC_KEY, ADMIN_SECRET
 */

const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
};

const RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  UPDATE_MESSAGE: 7,
  MODAL: 9,
};

const EPHEMERAL_FLAG = 64;

const BADGES = {
  first_quiz: { icon: "🌱", name: "初試啼聲", desc: "完成第 1 次正式測驗" },
  perfect_round: { icon: "🎯", name: "滿分狙擊手", desc: "單次正式測驗全對通關" },
  streak_3: { icon: "⚡", name: "三日起步", desc: "連續答題達 3 天" },
  streak_7: { icon: "🔥", name: "七日不滅", desc: "連續答題達 7 天" },
  practice_5: { icon: "📚", name: "勤學刷題王", desc: "累計完成 5 次單人刷題" },
  wrong_clear_3: { icon: "📕", name: "錯題終結者", desc: "讓 3 題錯題連續答對 2 次畢業" },
  duel_win_1: { icon: "⚔️", name: "決鬥勝者", desc: "在雙人 PK 決鬥拿下首勝" },
  scholar_50: { icon: "👑", name: "百題學者", desc: "正式答題滿 50 題且正確率 ≥ 80%" },
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function hexToUint8Array(hex) {
  if (!hex || hex.length % 2 !== 0) return new Uint8Array(0);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

async function verifyDiscordSignature(request, rawBody, publicKeyHex) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signature || !timestamp || !publicKeyHex) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToUint8Array(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, hexToUint8Array(signature), message);
  } catch {
    return false;
  }
}

function getCurrentTaiwanWeekId(now = new Date()) {
  const twMs = now.getTime() + 8 * 60 * 60 * 1000;
  const d = new Date(twMs);
  const utcDay = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - utcDay);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function diffDays(dateStrA, dateStrB) {
  if (!dateStrA || !dateStrB) return 999;
  const a = Date.parse(`${dateStrA}T00:00:00Z`);
  const b = Date.parse(`${dateStrB}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 999;
  return Math.round((b - a) / 86400000);
}

function calcStreakBonus(streak) {
  if (streak >= 7) return 10;
  if (streak >= 3) return 5;
  return 0;
}

function getDisplayName(interaction) {
  const member = interaction.member;
  const user = member?.user || interaction.user || {};
  return member?.nick || user.global_name || user.username || "匿名讀者";
}

function getUserId(interaction) {
  return interaction.member?.user?.id || interaction.user?.id || "";
}

function getOptionValue(interaction, name) {
  const opts = interaction.data?.options || [];
  const found = opts.find((o) => o.name === name);
  return found ? found.value : null;
}

async function getKVJson(kv, key, fallback = null) {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function ensureProfile(existing, displayName) {
  const p = existing || {
    name: displayName,
    total_score: 0,
    total_answered: 0,
    total_correct: 0,
    streak: 0,
    max_streak: 0,
    last_quiz_date: "",
    weekly: {},
  };
  p.name = displayName || p.name || "匿名讀者";
  if (!p.weekly) p.weekly = {};
  if (!Array.isArray(p.badges)) p.badges = [];
  if (!p.wrong_bank || typeof p.wrong_bank !== "object") p.wrong_bank = {};
  if (typeof p.practice_sessions !== "number") p.practice_sessions = 0;
  if (typeof p.wrong_graduated !== "number") p.wrong_graduated = 0;
  if (!p.duel) p.duel = { wins: 0, losses: 0, draws: 0 };
  if (typeof p.official_rounds !== "number") p.official_rounds = 0;
  return p;
}

/** 檢查並頒發新成就徽章，回傳本次新解鎖的 badge key 陣列 */
function evaluateBadges(profile, context = {}) {
  const unlocked = new Set(profile.badges || []);
  const newlyUnlocked = [];
  const grant = (key) => {
    if (!unlocked.has(key) && BADGES[key]) {
      unlocked.add(key);
      newlyUnlocked.push(key);
    }
  };

  if (profile.official_rounds >= 1 || profile.total_answered > 0) grant("first_quiz");
  if (context.perfectOfficial) grant("perfect_round");
  if ((profile.max_streak || 0) >= 3 || (profile.streak || 0) >= 3) grant("streak_3");
  if ((profile.max_streak || 0) >= 7 || (profile.streak || 0) >= 7) grant("streak_7");
  if ((profile.practice_sessions || 0) >= 5) grant("practice_5");
  if ((profile.wrong_graduated || 0) >= 3) grant("wrong_clear_3");
  if ((profile.duel?.wins || 0) >= 1) grant("duel_win_1");
  if (
    (profile.total_answered || 0) >= 50 &&
    profile.total_correct / profile.total_answered >= 0.8
  ) {
    grant("scholar_50");
  }

  profile.badges = Array.from(unlocked);
  return newlyUnlocked;
}

function formatNewBadgesLine(newBadgeKeys) {
  if (!newBadgeKeys || !newBadgeKeys.length) return null;
  const names = newBadgeKeys.map((k) => `${BADGES[k].icon}【${BADGES[k].name}】`).join("、");
  return `🏅 **解鎖新成就徽章**：${names}！`;
}

function recordWrongBank(profile, qId, isCorrect, isWrongReviewMode = false) {
  if (!qId) return { graduated: false };
  if (!isCorrect) {
    const prev = profile.wrong_bank[qId] || { streak: 0, wrong_count: 0 };
    profile.wrong_bank[qId] = {
      streak: 0,
      wrong_count: (prev.wrong_count || 0) + 1,
      updated_at: Date.now(),
    };
    return { graduated: false };
  }
  // 答對：若該題原本就在錯題本裡，在 /wrong 模式下累計連對次數（連續答對 2 次畢業移出！）
  if (isWrongReviewMode && profile.wrong_bank[qId]) {
    const entry = profile.wrong_bank[qId];
    entry.streak = (entry.streak || 0) + 1;
    entry.updated_at = Date.now();
    if (entry.streak >= 2) {
      delete profile.wrong_bank[qId];
      profile.wrong_graduated = (profile.wrong_graduated || 0) + 1;
      return { graduated: true };
    }
    profile.wrong_bank[qId] = entry;
  }
  return { graduated: false };
}

function pickRandomItems(arr, count) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.min(count, copy.length));
}

function shortId() {
  return Math.random().toString(36).slice(2, 10);
}

function sortLeaderboardEntries(mapObj) {
  return Object.entries(mapObj || {})
    .map(([userId, entry]) => ({ userId, ...entry }))
    .sort((a, b) => {
      if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
      const rateA = a.answered ? a.correct / a.answered : 0;
      const rateB = b.answered ? b.correct / b.answered : 0;
      if (rateB !== rateA) return rateB - rateA;
      return (b.streak || 0) - (a.streak || 0);
    });
}

function formatRankLines(entries, limit = 10) {
  if (!entries.length) return "目前還沒有人作答，快去搶頭香吧！";
  const medals = ["🥇", "🥈", "🥉"];
  return entries
    .slice(0, limit)
    .map((item, idx) => {
      const prefix = medals[idx] || `\`${idx + 1}.\``;
      const rate = item.answered ? Math.round((item.correct / item.answered) * 100) : 0;
      const streakText = item.streak ? `｜🔥${item.streak}天` : "";
      const badgeText = item.badge_count ? `｜🏅${item.badge_count}` : "";
      return `${prefix} **${item.name}** — **${item.score} 分**（正確率 ${rate}%${streakText}${badgeText}）`;
    })
    .join("\n");
}

function buildScorecardEmbed(round, prog, profile, weekId, isReplay = false, newBadges = []) {
  const totalQ = round.questions.length;
  const correctCount = prog.correctCount || 0;
  const basePoints = prog.basePoints || 0;
  const streakBonus = prog.streakBonus || 0;
  const totalEarned = prog.totalEarned || 0;

  const wStats = profile?.weekly?.[weekId] || { score: 0 };
  const totalScore = profile?.total_score || 0;
  const streak = profile?.streak || 0;

  const headerPrefix = isReplay ? "📋 成績單重播｜" : "🎉 交卷完成！";
  const perfectNote = correctCount === totalQ ? " 🏆 全對通關！" : "";
  const color = correctCount === totalQ ? 0x10b981 : correctCount > 0 ? 0xf59e0b : 0x6366f1;

  const summaryLines = [
    `答對 **${correctCount}／${totalQ} 題**｜答題得分 **+${basePoints} 分**${round.is_weekend ? "（週末雙倍！）" : ""}`,
  ];
  if (streakBonus > 0) {
    summaryLines.push(
      `🔥 **連續答題第 ${streak} 天！額外獎勵 +${streakBonus} 分**（本次共獲得 **+${totalEarned} 分**）`
    );
  }
  const badgeLine = formatNewBadgesLine(newBadges);
  if (badgeLine) summaryLines.push(badgeLine);
  if (profile) {
    summaryLines.push(
      `📊 本週積分：**${wStats.score} 分**｜歷史總分：**${totalScore} 分**｜🔥 連勝：**${streak} 天**`
    );
  }
  const wrongCount = Object.keys(profile?.wrong_bank || {}).length;
  if (correctCount < totalQ) {
    summaryLines.push(`📕 答錯的題目已自動收入錯題本（目前共 ${wrongCount} 題），隨時可打 \`/wrong\` 重考！`);
  }

  const fields = round.questions.map((q) => {
    const qKey = String(q.q_index);
    const chosen = prog.answers?.[qKey] || "-";
    const ok = chosen === q.answer;
    const statusIcon = ok ? "✅" : "❌";
    const fieldValue = [
      `💡 **解析**：${q.explanation}`,
      q.action ? `🎯 **每日小行動**：${q.action}` : null,
      `📖 *來源：${q.book}〈${q.card_title}〉*`,
    ].filter(Boolean).join("\n");
    return {
      name: `第 ${q.q_index} 題 ${statusIcon} 你選 ${chosen}（正解：${q.answer}）`,
      value: fieldValue.slice(0, 1020),
      inline: false,
    };
  });

  return {
    title: `${headerPrefix}${round.title || "讀書小測驗"}${perfectNote}`,
    description: summaryLines.join("\n"),
    color,
    fields,
    footer: { text: "回覆僅自己可見｜/rank 排行榜｜/me 戰績徽章｜/wrong 錯題重考" },
  };
}

/** 處理正式每日／週末測驗的 A/B/C/D 按鈕 */
async function handleOfficialQuizButton(interaction, env, parts) {
  const [, roundId, qIndexStr, choice] = parts;
  const qIndex = Number(qIndexStr);
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);

  const round = await getKVJson(env.QUIZ_KV, `round:${roundId}`);
  if (!round || !Array.isArray(round.questions)) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⏰ 這份測驗已過期封存囉！歡迎挑戰最新的每日測驗。", flags: EPHEMERAL_FLAG },
    });
  }

  const targetQ = round.questions.find((q) => Number(q.q_index) === qIndex);
  if (!targetQ) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 找不到對應題目。", flags: EPHEMERAL_FLAG },
    });
  }

  const progKey = `prog:${roundId}:${userId}`;
  const userKey = `user:${userId}`;
  const [existingProg, existingProfile] = await Promise.all([
    getKVJson(env.QUIZ_KV, progKey),
    getKVJson(env.QUIZ_KV, userKey),
  ]);

  const weekId = round.week_id || getCurrentTaiwanWeekId();

  if (existingProg?.submitted) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: EPHEMERAL_FLAG,
        embeds: [buildScorecardEmbed(round, existingProg, existingProfile, weekId, true)],
      },
    });
  }

  const nowMs = Date.now();
  const isExpired = round.expires_at && nowMs > round.expires_at;
  if (isExpired) {
    const ok = choice === targetQ.answer;
    const title = ok ? `✅ 第 ${qIndex} 題你選對了！` : `❌ 第 ${qIndex} 題差一點！（你選了 **${choice}**）`;
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: [
          `${title} ⏰ *本次測驗已超過計分時間，不加分也不影響連勝*`,
          "",
          `📌 **正解：${targetQ.answer}**`,
          `💡 **解析**：${targetQ.explanation}`,
          `📖 *來源：${targetQ.book}〈${targetQ.card_title}〉*`,
        ].join("\n"),
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const prog = existingProg || { answers: {}, submitted: false };
  const totalQ = round.questions.length;

  if (prog.answers[qIndexStr]) {
    const answeredCount = Object.keys(prog.answers).length;
    const missingNums = round.questions
      .map((q) => q.q_index)
      .filter((idx) => !prog.answers[String(idx)])
      .map((idx) => `第 ${idx} 題`)
      .join("、");
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: `🔒 你已經鎖定 **第 ${qIndex} 題** 的答案（選項 **${prog.answers[qIndexStr]}**）囉！\n📋 目前進度：**${answeredCount}／${totalQ} 題**（還差 ${missingNums}，全部答完就會立刻公布完整成績單與每題解析！）`,
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  prog.answers[qIndexStr] = choice;
  const answeredCount = Object.keys(prog.answers).length;

  if (answeredCount < totalQ) {
    await env.QUIZ_KV.put(progKey, JSON.stringify(prog), { expirationTtl: 60 * 60 * 24 * 30 });
    const missingNums = round.questions
      .map((q) => q.q_index)
      .filter((idx) => !prog.answers[String(idx)])
      .map((idx) => `第 ${idx} 題`)
      .join("、");
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: `✅ 已鎖定 **第 ${qIndex} 題** 答案（選項 **${choice}**）！\n📋 作答進度：**${answeredCount}／${totalQ} 題**（還差 ${missingNums}，全部答完就會立刻公布成績單與逐題解析！）`,
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  // 全部答完 → 交卷計分＋寫入錯題本＋頒發徽章＋更新全群魔王題統計
  const profile = ensureProfile(existingProfile, displayName);
  let correctCount = 0;
  const statsUpdates = [];
  for (const q of round.questions) {
    const ok = prog.answers[String(q.q_index)] === q.answer;
    if (ok) correctCount += 1;
    recordWrongBank(profile, q.id, ok, false);
    statsUpdates.push({ q, ok });
  }

  const ptsPerQ = round.points_per_question || (round.is_weekend ? 20 : 10);
  const basePoints = correctCount * ptsPerQ;

  const quizDate = round.quiz_date || "";
  let streakBonus = 0;
  if (quizDate && profile.last_quiz_date !== quizDate) {
    const gap = diffDays(profile.last_quiz_date, quizDate);
    if (gap === 1) {
      profile.streak = (profile.streak || 0) + 1;
    } else if (gap > 1 || !profile.last_quiz_date) {
      profile.streak = 1;
    }
    if (profile.streak > (profile.max_streak || 0)) {
      profile.max_streak = profile.streak;
    }
    profile.last_quiz_date = quizDate;
    streakBonus = calcStreakBonus(profile.streak);
  }

  const totalEarned = basePoints + streakBonus;
  profile.total_score = (profile.total_score || 0) + totalEarned;
  profile.total_answered = (profile.total_answered || 0) + totalQ;
  profile.total_correct = (profile.total_correct || 0) + correctCount;
  profile.official_rounds = (profile.official_rounds || 0) + 1;

  const wStats = profile.weekly[weekId] || { score: 0, answered: 0, correct: 0 };
  wStats.score += totalEarned;
  wStats.answered += totalQ;
  wStats.correct += correctCount;
  profile.weekly[weekId] = wStats;

  const weekKeys = Object.keys(profile.weekly).sort();
  if (weekKeys.length > 8) {
    for (const oldKey of weekKeys.slice(0, weekKeys.length - 8)) {
      delete profile.weekly[oldKey];
    }
  }

  const newBadges = evaluateBadges(profile, { perfectOfficial: correctCount === totalQ });

  prog.submitted = true;
  prog.correctCount = correctCount;
  prog.basePoints = basePoints;
  prog.streakBonus = streakBonus;
  prog.totalEarned = totalEarned;
  prog.submittedAt = nowMs;

  const [totalLb, weekLb, qStats] = await Promise.all([
    getKVJson(env.QUIZ_KV, "lb:total", {}),
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "stats:questions", {}),
  ]);

  for (const { q, ok } of statsUpdates) {
    if (!q.id) continue;
    const prev = qStats[q.id] || {
      book: q.book || "未分類",
      card_title: q.card_title || "",
      attempts: 0,
      wrong: 0,
    };
    prev.book = q.book || prev.book;
    prev.card_title = q.card_title || prev.card_title;
    prev.attempts = (prev.attempts || 0) + 1;
    if (!ok) prev.wrong = (prev.wrong || 0) + 1;
    qStats[q.id] = prev;
  }

  totalLb[userId] = {
    name: displayName,
    score: profile.total_score,
    answered: profile.total_answered,
    correct: profile.total_correct,
    streak: profile.streak,
    badge_count: profile.badges.length,
  };
  weekLb[userId] = {
    name: displayName,
    score: wStats.score,
    answered: wStats.answered,
    correct: wStats.correct,
    streak: profile.streak,
    badge_count: profile.badges.length,
  };

  await Promise.all([
    env.QUIZ_KV.put(progKey, JSON.stringify(prog), { expirationTtl: 60 * 60 * 24 * 30 }),
    env.QUIZ_KV.put(userKey, JSON.stringify(profile)),
    env.QUIZ_KV.put("lb:total", JSON.stringify(totalLb)),
    env.QUIZ_KV.put(`lb:week:${weekId}`, JSON.stringify(weekLb), { expirationTtl: 60 * 60 * 24 * 60 }),
    env.QUIZ_KV.put("stats:questions", JSON.stringify(qStats)),
  ]);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      flags: EPHEMERAL_FLAG,
      embeds: [buildScorecardEmbed(round, prog, profile, weekId, false, newBadges)],
    },
  });
}

/** 組合「單人刷題 / 錯題重考 / 雙人PK私密作答」的題目畫面（原地翻頁） */
function buildPrivateQuestionView(session, stepIdx, prefix, sessionId) {
  const q = session.questions[stepIdx];
  const total = session.questions.length;
  const modeLabel =
    session.mode === "wrong"
      ? "📕 錯題本重考"
      : session.mode === "duel"
      ? "⚔️ 雙人 PK 決鬥"
      : "⚡ 單人刷題練習";
  const color = session.mode === "wrong" ? 0xef4444 : session.mode === "duel" ? 0xf59e0b : 0x3b82f6;

  const optionsText = ["A", "B", "C", "D"]
    .map((k) => `**${k}.** ${q.options[k]}`)
    .join("\n");

  return {
    embeds: [
      {
        title: `${modeLabel}｜第 ${stepIdx + 1}／${total} 題`,
        description: `${q.question}\n\n${optionsText}`,
        color,
        footer: {
          text: `📚 ${q.book}｜${q.type || "實戰題"}｜全部答完即顯示完整成績單與逐題解析（僅自己可見）`,
        },
      },
    ],
    components: [
      {
        type: 1,
        components: ["A", "B", "C", "D"].map((k) => ({
          type: 2,
          style: 1,
          label: k,
          custom_id: `${prefix}:${sessionId}:${stepIdx}:${k}`,
        })),
      },
    ],
  };
}

async function handlePracticeCommand(interaction, env) {
  const userId = getUserId(interaction);
  const bookFilter = getOptionValue(interaction, "book");
  const bank = await getKVJson(env.QUIZ_KV, "question_bank");
  if (!bank || !Array.isArray(bank) || bank.length === 0) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "⚠️ 雲端題庫尚未同步！請管理員到 GitHub Actions 執行一次「⚙️ 同步題庫與註冊斜線指令」。",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  let pool = bookFilter ? bank.filter((q) => q.book === bookFilter) : bank;
  if (!pool.length) pool = bank;

  const chosen = pickRandomItems(pool, 3);
  const sessId = `p_${shortId()}`;
  const session = {
    mode: "practice",
    userId,
    bookFilter: bookFilter || "全部書籍",
    questions: chosen,
    answers: [],
    startedAt: Date.now(),
  };

  await env.QUIZ_KV.put(`priv:${sessId}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 2 });
  const view = buildPrivateQuestionView(session, 0, "priv", sessId);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { ...view, flags: EPHEMERAL_FLAG },
  });
}

async function handleWrongCommand(interaction, env) {
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);
  const [bank, existingProfile] = await Promise.all([
    getKVJson(env.QUIZ_KV, "question_bank"),
    getKVJson(env.QUIZ_KV, `user:${userId}`),
  ]);

  if (!bank || !Array.isArray(bank) || bank.length === 0) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "⚠️ 雲端題庫尚未同步！請管理員到 GitHub Actions 執行一次「⚙️ 同步題庫與註冊斜線指令」。",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const profile = ensureProfile(existingProfile, displayName);
  const wrongIds = Object.keys(profile.wrong_bank || {});
  if (!wrongIds.length) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "🎉 太強了！你的錯題本目前是 **空的（0 題）**，沒有需要補救的弱點！想練手感的話可以試試 `/practice` 單人刷題喔 🦉",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const qById = new Map(bank.map((q) => [q.id, q]));
  const wrongQuestions = wrongIds.map((id) => qById.get(id)).filter(Boolean);
  if (!wrongQuestions.length) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "🎉 你的錯題本目前沒有可重考的題目！", flags: EPHEMERAL_FLAG },
    });
  }

  const chosen = pickRandomItems(wrongQuestions, 3);
  const sessId = `w_${shortId()}`;
  const session = {
    mode: "wrong",
    userId,
    questions: chosen,
    answers: [],
    startedAt: Date.now(),
  };

  await env.QUIZ_KV.put(`priv:${sessId}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 2 });
  const view = buildPrivateQuestionView(session, 0, "priv", sessId);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { ...view, flags: EPHEMERAL_FLAG },
  });
}

/** 處理 /practice 與 /wrong 的原地翻頁按鈕 */
async function handlePrivateQuizButton(interaction, env, parts) {
  const [, sessId, stepStr, choice] = parts;
  const stepIdx = Number(stepStr);
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);

  const session = await getKVJson(env.QUIZ_KV, `priv:${sessId}`);
  if (!session) {
    return jsonResponse({
      type: RESPONSE_TYPE.UPDATE_MESSAGE,
      data: { content: "⏰ 這次練習已逾時，請重新輸入 `/practice` 或 `/wrong` 開始新一輪！", embeds: [], components: [] },
    });
  }

  if (session.userId !== userId) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "這不是你的練習視窗喔！", flags: EPHEMERAL_FLAG },
    });
  }

  session.answers[stepIdx] = choice;
  const nextStep = stepIdx + 1;

  if (nextStep < session.questions.length) {
    await env.QUIZ_KV.put(`priv:${sessId}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 2 });
    const view = buildPrivateQuestionView(session, nextStep, "priv", sessId);
    return jsonResponse({ type: RESPONSE_TYPE.UPDATE_MESSAGE, data: view });
  }

  // 全部答完 → 結算練習／錯題重考
  const userKey = `user:${userId}`;
  const existingProfile = await getKVJson(env.QUIZ_KV, userKey);
  const profile = ensureProfile(existingProfile, displayName);

  const isWrongMode = session.mode === "wrong";
  let correctCount = 0;
  let graduatedCount = 0;

  const fields = session.questions.map((q, idx) => {
    const chosen = session.answers[idx] || "-";
    const ok = chosen === q.answer;
    if (ok) correctCount += 1;
    const res = recordWrongBank(profile, q.id, ok, isWrongMode);
    if (res.graduated) graduatedCount += 1;

    let extraTag = "";
    if (isWrongMode) {
      if (res.graduated) extraTag = " 🎓 已連對 2 次畢業移出錯題本！";
      else if (ok) extraTag = "（連對 1/2 次，再對 1 次就畢業！）";
      else extraTag = "（連對歸零，留在錯題本）";
    }

    return {
      name: `第 ${idx + 1} 題 ${ok ? "✅" : "❌"} 你選 ${chosen}（正解：${q.answer}）${extraTag}`,
      value: [
        `💡 **解析**：${q.explanation}`,
        q.action ? `🎯 **每日小行動**：${q.action}` : null,
        `📖 *來源：${q.book}〈${q.card_title}〉*`,
      ].filter(Boolean).join("\n").slice(0, 1020),
      inline: false,
    };
  });

  if (session.mode === "practice") {
    profile.practice_sessions = (profile.practice_sessions || 0) + 1;
  }

  const newBadges = evaluateBadges(profile);
  const weekId = getCurrentTaiwanWeekId();

  // 若有新徽章，順手更新排行榜上的徽章數
  const puts = [
    env.QUIZ_KV.put(userKey, JSON.stringify(profile)),
    env.QUIZ_KV.delete(`priv:${sessId}`),
  ];
  if (newBadges.length) {
    const [totalLb, weekLb] = await Promise.all([
      getKVJson(env.QUIZ_KV, "lb:total", {}),
      getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    ]);
    if (totalLb[userId]) {
      totalLb[userId].badge_count = profile.badges.length;
      puts.push(env.QUIZ_KV.put("lb:total", JSON.stringify(totalLb)));
    }
    if (weekLb[userId]) {
      weekLb[userId].badge_count = profile.badges.length;
      puts.push(env.QUIZ_KV.put(`lb:week:${weekId}`, JSON.stringify(weekLb), { expirationTtl: 60 * 60 * 24 * 60 }));
    }
  }
  await Promise.all(puts);

  const remainWrong = Object.keys(profile.wrong_bank || {}).length;
  const descLines = [
    `答對 **${correctCount}／${session.questions.length} 題** *(純練功不計週榜分，累積次數解鎖成就徽章)*`,
  ];
  if (isWrongMode) {
    descLines.push(`🎓 本次畢業移出 **${graduatedCount} 題**｜目前錯題本剩餘 **${remainWrong} 題**`);
  } else {
    descLines.push(`📚 累計刷題完成：**${profile.practice_sessions} 次**｜錯題本目前：**${remainWrong} 題**`);
  }
  const badgeLine = formatNewBadgesLine(newBadges);
  if (badgeLine) descLines.push(badgeLine);

  const title = isWrongMode
    ? `📕 錯題本重考完成！`
    : `⚡ 單人刷題完成（${session.bookFilter}）！`;

  return jsonResponse({
    type: RESPONSE_TYPE.UPDATE_MESSAGE,
    data: {
      embeds: [
        {
          title,
          description: descLines.join("\n"),
          color: correctCount === session.questions.length ? 0x10b981 : 0x3b82f6,
          fields,
          footer: { text: "想再練一輪隨時輸入 /practice 或 /wrong｜/me 看成就徽章" },
        },
      ],
      components: [],
    },
  });
}

/** 組合雙人 PK 公開戰帖卡片 */
function buildDuelPublicCard(duel) {
  const cDone = Boolean(duel.results?.[duel.challenger.id]);
  const oDone = Boolean(duel.results?.[duel.opponent.id]);

  if (duel.settled && cDone && oDone) {
    const rC = duel.results[duel.challenger.id];
    const rO = duel.results[duel.opponent.id];
    const secC = (rC.durationMs / 1000).toFixed(1);
    const secO = (rO.durationMs / 1000).toFixed(1);

    let winnerBanner = "🤝 **平手！兩人實力不相上下！**";
    if (duel.winnerId === duel.challenger.id) {
      winnerBanner = `🏆 **${duel.challenger.name} 獲勝！**`;
    } else if (duel.winnerId === duel.opponent.id) {
      winnerBanner = `🏆 **${duel.opponent.name} 獲勝！**`;
    }

    return {
      embeds: [
        {
          title: `⚔️ 讀書 PK 決鬥結果揭曉！（${duel.bookLabel}）`,
          description: [
            winnerBanner,
            "",
            `• **${duel.challenger.name}**：答對 **${rC.correct}／${duel.questions.length} 題**（耗時 ${secC} 秒）`,
            `• **${duel.opponent.name}**：答對 **${rO.correct}／${duel.questions.length} 題**（耗時 ${secO} 秒）`,
          ].join("\n"),
          color: 0x10b981,
          footer: { text: "決鬥勝敗已寫入 /me 戰績與成就徽章｜想再戰一局請輸入 /duel" },
        },
      ],
      components: [],
    };
  }

  const statusC = cDone ? "✅ 已交卷" : "⏳ 尚未作答";
  const statusO = oDone ? "✅ 已交卷" : "⏳ 尚未作答";
  const bothDone = cDone && oDone;

  return {
    embeds: [
      {
        title: `⚔️ 讀書 PK 決鬥戰帖！（${duel.bookLabel}｜共 3 題）`,
        description: [
          `<@${duel.challenger.id}> 向 <@${duel.opponent.id}> 發起讀書小測驗 PK 挑戰！`,
          `兩人將考**完全相同的 3 題**（私密作答防偷看，同分由耗時較短者勝）⚡`,
          "",
          `• **${duel.challenger.name}**：${statusC}`,
          `• **${duel.opponent.name}**：${statusO}`,
        ].join("\n"),
        color: 0xf59e0b,
        footer: {
          text: bothDone
            ? "雙方都已完賽！快點下方「揭曉勝負」公布結果！"
            : "雙方請點下方「開始作答」進入私密考場，兩人都交卷後按「揭曉勝負」",
        },
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: "⚔️ 開始作答（僅雙方可點）",
            custom_id: `duelstart:${duel.id}`,
          },
          {
            type: 2,
            style: 3,
            label: bothDone ? "🏆 揭曉勝負！" : "🔄 更新戰況",
            custom_id: `duelcheck:${duel.id}`,
          },
        ],
      },
    ],
  };
}

async function handleDuelCommand(interaction, env) {
  const challengerId = getUserId(interaction);
  const challengerName = getDisplayName(interaction);
  const opponentId = getOptionValue(interaction, "opponent");
  const bookFilter = getOptionValue(interaction, "book");

  if (!opponentId || opponentId === challengerId) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 不能跟自己決鬥喔！請選擇一位群組朋友來 PK ⚔️", flags: EPHEMERAL_FLAG },
    });
  }

  const resolvedUser = interaction.data?.resolved?.users?.[opponentId];
  const resolvedMember = interaction.data?.resolved?.members?.[opponentId];
  if (resolvedUser?.bot) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "🦉 貓頭鷹是裁判不能下場打啦！請選一位真實朋友來 PK ⚔️", flags: EPHEMERAL_FLAG },
    });
  }
  const opponentName =
    resolvedMember?.nick || resolvedUser?.global_name || resolvedUser?.username || "挑戰對象";

  const bank = await getKVJson(env.QUIZ_KV, "question_bank");
  if (!bank || !Array.isArray(bank) || bank.length === 0) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "⚠️ 雲端題庫尚未同步！請管理員到 GitHub Actions 執行一次「⚙️ 同步題庫與註冊斜線指令」。",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  let pool = bookFilter ? bank.filter((q) => q.book === bookFilter) : bank;
  if (!pool.length) pool = bank;

  const duelId = `d_${shortId()}`;
  const duel = {
    id: duelId,
    bookLabel: bookFilter || "全書隨機",
    challenger: { id: challengerId, name: challengerName },
    opponent: { id: opponentId, name: opponentName },
    questions: pickRandomItems(pool, 3),
    results: {},
    settled: false,
    winnerId: null,
    createdAt: Date.now(),
  };

  await env.QUIZ_KV.put(`duel:${duelId}`, JSON.stringify(duel), { expirationTtl: 60 * 60 * 24 });

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: buildDuelPublicCard(duel),
  });
}

async function handleDuelStartButton(interaction, env, duelId) {
  const userId = getUserId(interaction);
  const duel = await getKVJson(env.QUIZ_KV, `duel:${duelId}`);
  if (!duel) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⏰ 這場決鬥戰帖已經過期囉！歡迎輸入 `/duel` 重新開局。", flags: EPHEMERAL_FLAG },
    });
  }

  if (userId !== duel.challenger.id && userId !== duel.opponent.id) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "👀 你是這場決鬥的觀眾，只有對戰雙方能點「開始作答」喔！", flags: EPHEMERAL_FLAG },
    });
  }

  if (duel.results?.[userId]) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "✅ 你已經完成這場決鬥的作答囉！點公開戰帖上的「🔄 更新戰況／🏆 揭曉勝負」即可查看結果。",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const sessId = `${duelId}_${userId}`;
  const session = {
    mode: "duel",
    duelId,
    userId,
    questions: duel.questions,
    answers: [],
    startedAt: Date.now(),
  };

  await env.QUIZ_KV.put(`duelsess:${sessId}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 2 });
  const view = buildPrivateQuestionView(session, 0, "duelans", sessId);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { ...view, flags: EPHEMERAL_FLAG },
  });
}

async function handleDuelAnswerButton(interaction, env, parts) {
  const [, sessId, stepStr, choice] = parts;
  const stepIdx = Number(stepStr);
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);

  const session = await getKVJson(env.QUIZ_KV, `duelsess:${sessId}`);
  if (!session) {
    return jsonResponse({
      type: RESPONSE_TYPE.UPDATE_MESSAGE,
      data: { content: "⏰ 決鬥作答視窗已過期，請回到戰帖重按「開始作答」。", embeds: [], components: [] },
    });
  }

  session.answers[stepIdx] = choice;
  const nextStep = stepIdx + 1;

  if (nextStep < session.questions.length) {
    await env.QUIZ_KV.put(`duelsess:${sessId}`, JSON.stringify(session), { expirationTtl: 60 * 60 * 2 });
    const view = buildPrivateQuestionView(session, nextStep, "duelans", sessId);
    return jsonResponse({ type: RESPONSE_TYPE.UPDATE_MESSAGE, data: view });
  }

  // 完成 3 題 → 寫入決鬥結果並結算錯題本
  const durationMs = Math.max(1000, Date.now() - (session.startedAt || Date.now()));
  const [duel, existingProfile] = await Promise.all([
    getKVJson(env.QUIZ_KV, `duel:${session.duelId}`),
    getKVJson(env.QUIZ_KV, `user:${userId}`),
  ]);

  const profile = ensureProfile(existingProfile, displayName);
  let correctCount = 0;
  const fields = session.questions.map((q, idx) => {
    const chosen = session.answers[idx] || "-";
    const ok = chosen === q.answer;
    if (ok) correctCount += 1;
    recordWrongBank(profile, q.id, ok, false);
    return {
      name: `第 ${idx + 1} 題 ${ok ? "✅" : "❌"} 你選 ${chosen}（正解：${q.answer}）`,
      value: [
        `💡 **解析**：${q.explanation}`,
        q.action ? `🎯 **每日小行動**：${q.action}` : null,
        `📖 *來源：${q.book}〈${q.card_title}〉*`,
      ].filter(Boolean).join("\n").slice(0, 1020),
      inline: false,
    };
  });

  let footerNote = "回到頻道點公開戰帖上的「🔄 更新戰況／🏆 揭曉勝負」查看最終結果！";
  if (duel) {
    if (!duel.results) duel.results = {};
    duel.results[userId] = { correct: correctCount, durationMs, finishedAt: Date.now() };
    await env.QUIZ_KV.put(`duel:${duel.id}`, JSON.stringify(duel), { expirationTtl: 60 * 60 * 24 });
    const otherId = userId === duel.challenger.id ? duel.opponent.id : duel.challenger.id;
    if (duel.results[otherId]) {
      footerNote = "🎉 雙方都已完賽！快回頻道點戰帖上的「🏆 揭曉勝負」公布最終結果！";
    }
  }

  await Promise.all([
    env.QUIZ_KV.put(`user:${userId}`, JSON.stringify(profile)),
    env.QUIZ_KV.delete(`duelsess:${sessId}`),
  ]);

  return jsonResponse({
    type: RESPONSE_TYPE.UPDATE_MESSAGE,
    data: {
      embeds: [
        {
          title: `⚔️ 決鬥交卷完成！你答對 ${correctCount}／${session.questions.length} 題`,
          description: `⏱️ 耗時：**${(durationMs / 1000).toFixed(1)} 秒**\n${footerNote}`,
          color: 0xf59e0b,
          fields,
        },
      ],
      components: [],
    },
  });
}

async function handleDuelCheckButton(interaction, env, duelId) {
  const duel = await getKVJson(env.QUIZ_KV, `duel:${duelId}`);
  if (!duel) {
    return jsonResponse({
      type: RESPONSE_TYPE.UPDATE_MESSAGE,
      data: { content: "⏰ 這場決鬥戰帖已過期。", embeds: [], components: [] },
    });
  }

  const cId = duel.challenger.id;
  const oId = duel.opponent.id;
  const rC = duel.results?.[cId];
  const rO = duel.results?.[oId];

  // 雙方都完賽且尚未結算 → 正式結算勝敗場＋頒發決鬥徽章
  if (rC && rO && !duel.settled) {
    let winnerId = null;
    if (rC.correct > rO.correct) winnerId = cId;
    else if (rO.correct > rC.correct) winnerId = oId;
    else if (rC.durationMs < rO.durationMs) winnerId = cId;
    else if (rO.durationMs < rC.durationMs) winnerId = oId;

    duel.settled = true;
    duel.winnerId = winnerId;

    const [pCRaw, pORaw] = await Promise.all([
      getKVJson(env.QUIZ_KV, `user:${cId}`),
      getKVJson(env.QUIZ_KV, `user:${oId}`),
    ]);
    const pC = ensureProfile(pCRaw, duel.challenger.name);
    const pO = ensureProfile(pORaw, duel.opponent.name);

    if (winnerId === cId) {
      pC.duel.wins += 1;
      pO.duel.losses += 1;
    } else if (winnerId === oId) {
      pO.duel.wins += 1;
      pC.duel.losses += 1;
    } else {
      pC.duel.draws += 1;
      pO.duel.draws += 1;
    }

    evaluateBadges(pC);
    evaluateBadges(pO);

    await Promise.all([
      env.QUIZ_KV.put(`duel:${duel.id}`, JSON.stringify(duel), { expirationTtl: 60 * 60 * 24 }),
      env.QUIZ_KV.put(`user:${cId}`, JSON.stringify(pC)),
      env.QUIZ_KV.put(`user:${oId}`, JSON.stringify(pO)),
    ]);
  }

  return jsonResponse({
    type: RESPONSE_TYPE.UPDATE_MESSAGE,
    data: buildDuelPublicCard(duel),
  });
}

async function handleRankCommand(env) {
  const weekId = getCurrentTaiwanWeekId();
  const [weekLb, totalLb] = await Promise.all([
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "lb:total", {}),
  ]);

  const weekEntries = sortLeaderboardEntries(weekLb);
  const totalEntries = sortLeaderboardEntries(totalLb);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [
        {
          title: `🏆 讀書小測驗排行榜（${weekId}）`,
          color: 0xf59e0b,
          fields: [
            {
              name: "📅 本週積分榜 Top 10（每週日 22:00 結算重置）",
              value: formatRankLines(weekEntries, 10),
              inline: false,
            },
            {
              name: "🌟 歷史總積分榜 Top 10",
              value: formatRankLines(totalEntries, 10),
              inline: false,
            },
          ],
          footer: { text: "/me 看戰績與徽章｜/practice 隨時刷題｜/wrong 錯題重考｜/duel 雙人 PK" },
        },
      ],
    },
  });
}

async function handleMeCommand(interaction, env) {
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);
  const weekId = getCurrentTaiwanWeekId();

  const [existingProfile, weekLb, totalLb] = await Promise.all([
    getKVJson(env.QUIZ_KV, `user:${userId}`),
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "lb:total", {}),
  ]);

  if (!existingProfile) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: `👋 嗨 **${displayName}**！你還沒有測驗紀錄喔，快去點選今天的 A/B/C/D 按鈕，或輸入 \`/practice\` 開始累積戰績吧！`,
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const profile = ensureProfile(existingProfile, displayName);
  const wStats = profile.weekly?.[weekId] || { score: 0, answered: 0, correct: 0 };
  const totalRate = profile.total_answered
    ? Math.round((profile.total_correct / profile.total_answered) * 100)
    : 0;
  const weekRate = wStats.answered
    ? Math.round((wStats.correct / wStats.answered) * 100)
    : 0;

  const weekOrder = sortLeaderboardEntries(weekLb);
  const totalOrder = sortLeaderboardEntries(totalLb);
  const weekRank = weekOrder.findIndex((e) => e.userId === userId) + 1;
  const totalRank = totalOrder.findIndex((e) => e.userId === userId) + 1;

  const wrongCount = Object.keys(profile.wrong_bank || {}).length;
  const badgeList = (profile.badges || [])
    .filter((k) => BADGES[k])
    .map((k) => `${BADGES[k].icon} **${BADGES[k].name}**`)
    .join("　");

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      flags: EPHEMERAL_FLAG,
      embeds: [
        {
          title: `🦉 ${displayName} 的專屬讀書戰績`,
          color: 0x6366f1,
          fields: [
            {
              name: `📅 本週戰績（${weekId}）`,
              value: `積分：**${wStats.score} 分**（第 ${weekRank || "-"} 名）\n答題：${wStats.correct} / ${wStats.answered} 題（正確率 ${weekRate}%）`,
              inline: true,
            },
            {
              name: "🌟 歷史累計",
              value: `總分：**${profile.total_score} 分**（第 ${totalRank || "-"} 名）\n答題：${profile.total_correct} / ${profile.total_answered} 題（正確率 ${totalRate}%）`,
              inline: true,
            },
            {
              name: "🔥 連勝與練功統計",
              value: [
                `目前連勝：**${profile.streak || 0} 天**（最高 ${profile.max_streak || 0} 天）`,
                `📕 錯題本剩餘：**${wrongCount} 題**（已畢業 ${profile.wrong_graduated} 題）｜⚡ 刷題：**${profile.practice_sessions} 次**`,
                `⚔️ 決鬥戰績：**${profile.duel.wins} 勝 ${profile.duel.losses} 敗 ${profile.duel.draws} 平**`,
              ].join("\n"),
              inline: false,
            },
            {
              name: `🏅 已收藏成就徽章（${profile.badges.length}／${Object.keys(BADGES).length}）`,
              value: badgeList || "尚未解鎖徽章，快去完成一次測驗或刷題拿第一枚吧！",
              inline: false,
            },
          ],
        },
      ],
    },
  });
}

function checkAdminAuth(request, env) {
  const auth = request.headers.get("Authorization") || "";
  return Boolean(env.ADMIN_SECRET) && auth === `Bearer ${env.ADMIN_SECRET}`;
}

async function handleAdminRegisterRound(request, env) {
  if (!checkAdminAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
  const body = await request.json();
  if (!body.round_id || !Array.isArray(body.questions) || body.questions.length === 0) {
    return jsonResponse({ error: "Missing required fields: round_id, questions" }, 400);
  }
  const activeMap = (await getKVJson(env.QUIZ_KV, "active:questions", {})) || {};
  const nowMs = Date.now();
  for (const [k, exp] of Object.entries(activeMap)) {
    if (!exp || exp <= nowMs) delete activeMap[k];
  }
  const expiresAt = body.expires_at || nowMs + 24 * 60 * 60 * 1000;
  for (const q of body.questions) {
    if (q.id) {
      activeMap[q.id] = Math.max(activeMap[q.id] || 0, expiresAt);
    }
  }
  await Promise.all([
    env.QUIZ_KV.put(`round:${body.round_id}`, JSON.stringify(body), {
      expirationTtl: 60 * 60 * 24 * 30,
    }),
    env.QUIZ_KV.put("active:questions", JSON.stringify(activeMap)),
  ]);
  return jsonResponse({ ok: true, round_id: body.round_id, count: body.questions.length });
}

async function handleAdminSyncQuestions(request, env) {
  if (!checkAdminAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
  const body = await request.json();
  const questions = body.questions;
  if (!Array.isArray(questions) || questions.length === 0) {
    return jsonResponse({ error: "Missing questions array" }, 400);
  }
  await env.QUIZ_KV.put("question_bank", JSON.stringify(questions));
  return jsonResponse({ ok: true, synced: questions.length });
}

async function handleAdminLeaderboard(request, env) {
  if (!checkAdminAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
  const url = new URL(request.url);
  const weekId = url.searchParams.get("week_id") || getCurrentTaiwanWeekId();
  const [weekLb, totalLb] = await Promise.all([
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "lb:total", {}),
  ]);
  return jsonResponse({
    week_id: weekId,
    weekly: sortLeaderboardEntries(weekLb),
    total: sortLeaderboardEntries(totalLb),
  });
}

/** 公開網頁儀表板 JSON 資料（含魔王題防暴雷遮罩，不暴露個資與個人錯題） */
async function handleBoardApi(env) {
  const weekId = getCurrentTaiwanWeekId();
  const nowMs = Date.now();
  const [weekLb, totalLb, qStats, activeMap, bank] = await Promise.all([
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "lb:total", {}),
    getKVJson(env.QUIZ_KV, "stats:questions", {}),
    getKVJson(env.QUIZ_KV, "active:questions", {}),
    getKVJson(env.QUIZ_KV, "question_bank", []),
  ]);

  const weekly = sortLeaderboardEntries(weekLb).slice(0, 10).map((e) => ({
    name: e.name,
    score: e.score || 0,
    answered: e.answered || 0,
    correct: e.correct || 0,
    rate: e.answered ? Math.round((e.correct / e.answered) * 100) : 0,
    streak: e.streak || 0,
    badge_count: e.badge_count || 0,
  }));

  const total = sortLeaderboardEntries(totalLb).slice(0, 10).map((e) => ({
    name: e.name,
    score: e.score || 0,
    answered: e.answered || 0,
    correct: e.correct || 0,
    rate: e.answered ? Math.round((e.correct / e.answered) * 100) : 0,
    streak: e.streak || 0,
    badge_count: e.badge_count || 0,
  }));

  const weeklyAnswers = Object.values(weekLb).reduce((acc, e) => acc + (e.answered || 0), 0);
  const totalAnswers = Object.values(totalLb).reduce((acc, e) => acc + (e.answered || 0), 0);
  const totalCorrect = Object.values(totalLb).reduce((acc, e) => acc + (e.correct || 0), 0);
  const avgAccuracy = totalAnswers ? Math.round((totalCorrect / totalAnswers) * 100) : 0;

  const qById = new Map((Array.isArray(bank) ? bank : []).map((q) => [q.id, q]));

  // 各書平均正確率
  const bookAgg = {};
  for (const st of Object.values(qStats)) {
    const b = st.book || "未分類";
    if (!bookAgg[b]) bookAgg[b] = { book: b, attempts: 0, wrong: 0 };
    bookAgg[b].attempts += st.attempts || 0;
    bookAgg[b].wrong += st.wrong || 0;
  }
  const books = Object.values(bookAgg)
    .map((b) => ({
      book: b.book,
      attempts: b.attempts,
      accuracy: b.attempts ? Math.round(((b.attempts - b.wrong) / b.attempts) * 100) : 0,
    }))
    .sort((a, b) => b.accuracy - a.accuracy);

  // 全群魔王題 Top 5（進行中題目只秀書名＋錯誤率，絕不暴雷！）
  const hardQuestions = Object.entries(qStats)
    .filter(([, st]) => (st.attempts || 0) >= 1 && (st.wrong || 0) > 0)
    .map(([id, st]) => {
      const expiresAt = activeMap[id] || 0;
      const isLocked = expiresAt > nowMs;
      const missRate = Math.round((st.wrong / st.attempts) * 100);
      const qData = qById.get(id);
      if (isLocked) {
        return {
          id,
          book: st.book || qData?.book || "讀書卡片",
          attempts: st.attempts,
          wrong: st.wrong,
          missRate,
          locked: true,
        };
      }
      return {
        id,
        book: st.book || qData?.book || "讀書卡片",
        card_title: st.card_title || qData?.card_title || "",
        attempts: st.attempts,
        wrong: st.wrong,
        missRate,
        locked: false,
        question: qData?.question || "",
        answer: qData?.answer || "",
        answer_text: qData?.options?.[qData.answer] || "",
        explanation: qData?.explanation || "",
      };
    })
    .sort((a, b) => {
      if (b.missRate !== a.missRate) return b.missRate - a.missRate;
      return b.wrong - a.wrong;
    })
    .slice(0, 5);

  return jsonResponse({
    week_id: weekId,
    updated_at: new Date(nowMs).toISOString(),
    overview: {
      weekly_answers: weeklyAnswers,
      participants: Object.keys(totalLb).length,
      avg_accuracy: avgAccuracy,
      bank_count: Array.isArray(bank) ? bank.length : 0,
    },
    weekly,
    total,
    books,
    hard_questions: hardQuestions,
  });
}

const BOARD_HTML = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>🦉 讀書卡片小測驗｜即時排行榜儀表板</title>
<style>
  :root {
    --bg: #0f172a;
    --bg-card: #1e293b;
    --bg-soft: #273549;
    --border: rgba(148, 163, 184, 0.16);
    --text: #f1f5f9;
    --muted: #94a3b8;
    --gold: #f59e0b;
    --indigo: #818cf8;
    --green: #34d399;
    --red: #f87171;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "Noto Sans TC", sans-serif;
    background: radial-gradient(circle at top right, #1e1b4b 0%, var(--bg) 45%, #090d16 100%);
    color: var(--text);
    min-height: 100vh;
    padding: 24px 16px 60px;
    line-height: 1.55;
  }
  .wrap { max-width: 900px; margin: 0 auto; }
  header {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
    gap: 12px; margin-bottom: 22px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .owl {
    width: 48px; height: 48px; border-radius: 14px; display: grid; place-items: center;
    font-size: 26px; background: linear-gradient(135deg, #4f46e5, #f59e0b);
    box-shadow: 0 8px 24px rgba(79, 70, 229, 0.35);
  }
  h1 { font-size: 1.35rem; font-weight: 800; letter-spacing: 0.02em; }
  .subtitle { font-size: 0.85rem; color: var(--muted); }
  .pill {
    font-size: 0.8rem; color: #fde68a; background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.35); padding: 6px 12px; border-radius: 999px;
  }
  .grid4 {
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 20px;
  }
  @media (max-width: 640px) { .grid4 { grid-template-columns: repeat(2, 1fr); } }
  .stat {
    background: var(--bg-card); border: 1px solid var(--border); border-radius: 16px;
    padding: 16px;
  }
  .stat .label { font-size: 0.8rem; color: var(--muted); margin-bottom: 6px; }
  .stat .val { font-size: 1.65rem; font-weight: 800; color: var(--text); }
  .stat .val.gold { color: var(--gold); }
  .stat .val.green { color: var(--green); }
  .stat .val.indigo { color: var(--indigo); }
  .card {
    background: var(--bg-card); border: 1px solid var(--border); border-radius: 18px;
    padding: 20px; margin-bottom: 18px;
  }
  .card-head {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
    gap: 10px; margin-bottom: 14px;
  }
  .card h2 { font-size: 1.08rem; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .tabs {
    display: inline-flex; background: var(--bg); border-radius: 10px; padding: 3px;
    border: 1px solid var(--border);
  }
  .tab {
    border: 0; background: transparent; color: var(--muted); font-size: 0.85rem;
    padding: 6px 14px; border-radius: 8px; cursor: pointer; font-weight: 600;
  }
  .tab.active { background: var(--indigo); color: #0f172a; }
  .rank-list { display: flex; flex-direction: column; gap: 8px; }
  .rank-row {
    display: flex; align-items: center; gap: 12px; padding: 12px 14px;
    border-radius: 12px; background: var(--bg-soft); border: 1px solid transparent;
  }
  .rank-row.top1 { border-color: rgba(245, 158, 11, 0.45); background: rgba(245, 158, 11, 0.08); }
  .medal { width: 32px; text-align: center; font-size: 1.15rem; font-weight: 800; }
  .r-main { flex: 1; min-width: 0; }
  .r-name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .r-meta { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
  .r-score { font-size: 1.08rem; font-weight: 800; color: var(--gold); white-space: nowrap; }
  .bar-item { margin-bottom: 12px; }
  .bar-item:last-child { margin-bottom: 0; }
  .bar-top { display: flex; justify-content: space-between; font-size: 0.9rem; margin-bottom: 5px; }
  .bar-track { height: 10px; background: var(--bg); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #6366f1, #34d399); border-radius: 999px; }
  .hard-item {
    background: var(--bg-soft); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px; margin-bottom: 10px;
  }
  .hard-item:last-child { margin-bottom: 0; }
  .hard-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .badge-err {
    font-size: 0.78rem; font-weight: 700; color: #fecaca;
    background: rgba(239, 68, 68, 0.18); border: 1px solid rgba(239, 68, 68, 0.4);
    padding: 3px 9px; border-radius: 999px;
  }
  .badge-lock {
    font-size: 0.75rem; color: #fde68a; background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35); padding: 2px 8px; border-radius: 999px;
  }
  details { margin-top: 8px; }
  summary { cursor: pointer; font-size: 0.85rem; color: var(--indigo); font-weight: 600; }
  .ans-box {
    margin-top: 8px; padding: 10px 12px; border-radius: 10px;
    background: rgba(15, 23, 42, 0.65); font-size: 0.88rem; color: #e2e8f0;
  }
  .empty { color: var(--muted); font-size: 0.9rem; padding: 12px 0; text-align: center; }
  footer { text-align: center; color: var(--muted); font-size: 0.8rem; margin-top: 28px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="owl">🦉</div>
      <div>
        <h1>讀書卡片小測驗｜即時排行榜</h1>
        <div class="subtitle">只顯示公開戰績與全群統計，保護個人答題隱私</div>
      </div>
    </div>
    <div class="pill" id="weekPill">載入中...</div>
  </header>

  <section class="grid4">
    <div class="stat"><div class="label">📅 本週總作答題次</div><div class="val indigo" id="sWeekly">-</div></div>
    <div class="stat"><div class="label">👥 累計參與人數</div><div class="val" id="sUsers">-</div></div>
    <div class="stat"><div class="label">🎯 全群平均正確率</div><div class="val green" id="sAcc">-</div></div>
    <div class="stat"><div class="label">📚 雲端題庫總題數</div><div class="val gold" id="sBank">-</div></div>
  </section>

  <section class="card">
    <div class="card-head">
      <h2>🏆 讀書測驗排行榜 Top 10</h2>
      <div class="tabs">
        <button class="tab active" id="tabWeek" onclick="switchTab('week')">本週榜</button>
        <button class="tab" id="tabTotal" onclick="switchTab('total')">歷史總榜</button>
      </div>
    </div>
    <div class="rank-list" id="rankList"><div class="empty">讀取榜單中...</div></div>
  </section>

  <section class="card">
    <div class="card-head"><h2>📚 各書平均正確率</h2></div>
    <div id="bookList"><div class="empty">統計資料累積中...</div></div>
  </section>

  <section class="card">
    <div class="card-head">
      <h2>💀 全群魔王題 Top 5</h2>
      <span class="subtitle">進行中題目自動防暴雷 🔒</span>
    </div>
    <div id="hardList"><div class="empty">統計資料累積中...</div></div>
  </section>

  <footer>
    Discord 指令：<code>/rank</code> 排行榜 · <code>/me</code> 戰績與徽章 · <code>/practice</code> 刷題 · <code>/wrong</code> 錯題本 · <code>/duel</code> 雙人 PK
  </footer>
</div>
<script>
let DATA = null;
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function renderRank(mode) {
  const list = (DATA && DATA[mode]) || [];
  const el = document.getElementById('rankList');
  if (!list.length) {
    el.innerHTML = '<div class="empty">目前還沒有作答紀錄，快回 Discord 搶頭香吧！</div>';
    return;
  }
  const medals = ['🥇', '🥈', '🥉'];
  el.innerHTML = list.map((u, i) => {
    const m = medals[i] || (i + 1);
    const meta = ['正確率 ' + u.rate + '%', u.streak ? '🔥 ' + u.streak + ' 天' : '', u.badge_count ? '🏅 ' + u.badge_count + ' 徽章' : ''].filter(Boolean).join(' · ');
    return '<div class="rank-row ' + (i === 0 ? 'top1' : '') + '">' +
      '<div class="medal">' + m + '</div>' +
      '<div class="r-main"><div class="r-name">' + esc(u.name) + '</div><div class="r-meta">' + esc(meta) + '</div></div>' +
      '<div class="r-score">' + u.score + ' 分</div></div>';
  }).join('');
}
function switchTab(mode) {
  document.getElementById('tabWeek').classList.toggle('active', mode === 'week');
  document.getElementById('tabTotal').classList.toggle('active', mode === 'total');
  renderRank(mode);
}
async function loadBoard() {
  const res = await fetch('/api/board');
  DATA = await res.json();
  document.getElementById('weekPill').textContent = '📅 ' + DATA.week_id + ' 即時更新';
  document.getElementById('sWeekly').textContent = DATA.overview.weekly_answers;
  document.getElementById('sUsers').textContent = DATA.overview.participants;
  document.getElementById('sAcc').textContent = DATA.overview.avg_accuracy + '%';
  document.getElementById('sBank').textContent = DATA.overview.bank_count;
  renderRank('week');

  const bookEl = document.getElementById('bookList');
  if (!DATA.books.length) {
    bookEl.innerHTML = '<div class="empty">完成一次正式測驗後，這裡就會自動出現各書正確率！</div>';
  } else {
    bookEl.innerHTML = DATA.books.map(b =>
      '<div class="bar-item"><div class="bar-top"><span>' + esc(b.book) + '</span><span><b>' + b.accuracy + '%</b>（' + b.attempts + ' 題次）</span></div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + b.accuracy + '%"></div></div></div>'
    ).join('');
  }

  const hardEl = document.getElementById('hardList');
  if (!DATA.hard_questions.length) {
    hardEl.innerHTML = '<div class="empty">目前還沒有出現錯題紀錄，大家太強啦！🎉</div>';
  } else {
    hardEl.innerHTML = DATA.hard_questions.map((q, i) => {
      if (q.locked) {
        return '<div class="hard-item"><div class="hard-top"><b>#' + (i + 1) + ' ' + esc(q.book) + '</b><span><span class="badge-err">答錯率 ' + q.missRate + '%（' + q.wrong + '/' + q.attempts + '）</span> <span class="badge-lock">🔒 進行中不暴雷</span></span></div><div class="r-meta" style="margin-top:6px;">本題尚未截止，截止後將自動開放查看正解與解析。</div></div>';
      }
      return '<div class="hard-item"><div class="hard-top"><b>#' + (i + 1) + ' ' + esc(q.book) + (q.card_title ? '｜' + esc(q.card_title) : '') + '</b><span class="badge-err">答錯率 ' + q.missRate + '%（' + q.wrong + '/' + q.attempts + '）</span></div>' +
        '<details><summary>展開查看題目、正解與解析</summary><div class="ans-box">' +
        (q.question ? '<div style="margin-bottom:6px;"><b>題目：</b>' + esc(q.question) + '</div>' : '') +
        (q.answer ? '<div style="margin-bottom:6px;color:#34d399;"><b>正解：' + esc(q.answer) + '</b> ' + esc(q.answer_text) + '</div>' : '') +
        (q.explanation ? '<div><b>💡 解析：</b>' + esc(q.explanation) + '</div>' : '<div>完成題庫同步後即可顯示完整解析。</div>') +
        '</div></details></div>';
    }).join('');
  }
}
loadBoard().catch(() => {
  document.getElementById('rankList').innerHTML = '<div class="empty">暫時無法載入資料，請稍後重新整理。</div>';
});
</script>
</body>
</html>`;

// ============================================================
// 費曼口說筆記 v1（混合型 AI 教練 + 去贅詞精修 + /mynotes）
// ============================================================

const FEYNMAN_DAILY_BONUS = 20;

function getCurrentTaiwanDateStr(now = new Date()) {
  const twMs = now.getTime() + 8 * 60 * 60 * 1000;
  return new Date(twMs).toISOString().slice(0, 10);
}

async function handleAdminSyncFeynmanCards(request, env) {
  if (!checkAdminAuth(request, env)) return new Response("Unauthorized", { status: 401 });
  const body = await request.json();
  const cards = Array.isArray(body?.cards) ? body.cards : [];
  await env.QUIZ_KV.put("feynman:bank", JSON.stringify(cards));
  return jsonResponse({ ok: true, synced: cards.length });
}

async function handleAdminRegisterFeynmanRound(request, env) {
  if (!checkAdminAuth(request, env)) return new Response("Unauthorized", { status: 401 });
  const body = await request.json();
  if (!body?.round_id || !Array.isArray(body?.cards) || !body.cards.length) {
    return jsonResponse({ error: "Invalid feynman round payload" }, 400);
  }
  await env.QUIZ_KV.put(`feynman_round:${body.round_id}`, JSON.stringify(body), {
    expirationTtl: 60 * 60 * 24 * 14,
  });
  await env.QUIZ_KV.put("feynman:latest_round", JSON.stringify({
    round_id: body.round_id,
    date: body.date,
    book: body.book,
    count: body.cards.length,
  }));
  return jsonResponse({ ok: true, round_id: body.round_id, count: body.cards.length });
}

async function callGeminiFeynmanCoach(env, card, userAnswer) {
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  const model = (env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  if (!apiKey) {
    throw new Error("尚未在 Cloudflare Worker 設定 GEMINI_API_KEY");
  }

  const systemInstruction = `你是一位嚴格但公正的《費曼學習法》×《巨人筆記》「混合型 AI 讀書教練」。
你的任務是仔細批改使用者的「口語語音轉文字」輸出。**絕對不可以敷衍給高分，不可以「有講就給及格」**——請像真正的嚴師一樣拉開分數差距：
- 如果只是敷衍一兩句、照唸卡片標題、講空洞套話（例如「這個觀念很重要」「要好好執行」），或是跟原卡片意思相反，必須誠實給低分（總分 < 50）！
- 先肯定講對的地方，再**直接、具體點出失分原因**（哪個維度扣最多分、漏掉哪個關鍵邏輯、補上哪一句話就能拉到 85+ 分）。
- 把口語裡的贅詞（嗯、啊、就是、然後、那個、我覺得好像…）清乾淨，**嚴格保留使用者的原意、口吻與自身例子**，整理成 2～4 行可直接貼進 Obsidian 的乾淨筆記！

請針對以下 4 個維度各打 0～25 分（滿分 100，總分必須精準等於四項加總）：
1. core_accuracy（核心準確度 0～25）：是否真正抓到原卡片的核心觀點與因果機制？
   - 0～8：講偏、相反、完全沒講到重點
   - 9～16：只講到標題字面或一半觀念
   - 17～25：完整抓到核心機制與原因
2. feynman_clarity（白話理解度 0～25）：是否真的用「自己的白話」講懂？
   - 0～8：背名詞、空洞套話、像機器人唸稿
   - 9～16：大致白話但部分含糊跳躍
   - 17～25：連國三生都聽得懂，或有精準生活比喻
3. personal_link（生活連結與應用 0～25）：有無連結自身經驗、真實案例或具體行動？
   - 0～8：完全沒舉例、只有抽象道理
   - 9～16：只有模糊舉例（「比如說工作上…」）
   - 17～25：有具體個人經驗／情境或可執行步驟
4. logic_depth（表達完整與邏輯 0～25）：內容是否言之有物、邏輯連貫？
   - 0～8：只有敷衍一兩句、缺乏前因後果
   - 9～16：結構尚可但缺關鍵推論
   - 17～25：觀點清楚、因果連貫、收束完整

請「只」回傳合法 JSON（不要 markdown code fence），格式如下：
{
  "core_accuracy": 0到25的整數,
  "feynman_clarity": 0到25的整數,
  "personal_link": 0到25的整數,
  "logic_depth": 0到25的整數,
  "polished_note": "去贅詞、保留原意的精修版個人筆記（2～4行繁體中文，絕不硬塞使用者沒講的觀念）",
  "strength": "具體肯定使用者講對的核心（1～2句）",
  "weakness": "直接點出失分原因、哪裡講得不好／漏掉哪塊關鍵拼圖，以及『怎麼補就能拿高分』（2～3句）",
  "next_action": "1 句具體可執行的明日小行動（優先從使用者的話或卡片總結提煉）"
}`;

  const userPrompt = `【書籍】${card.book}
【卡片標題】${card.card_title}
【原卡片核心觀點（批改依據）】
${card.core_points}
【原卡片建議行動】${card.action || "無"}

【給使用者的問題】${card.prompt}
【使用者的口語回答（語音轉文字）】
${userAnswer}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const thinkingLevel = (env.GEMINI_THINKING_LEVEL || "low").trim().toLowerCase();
  const thinkingConfig = /^gemini-2\.5/i.test(model)
    ? { thinkingBudget: thinkingLevel === "low" ? 0 : 1024 }
    : { thinkingLevel };

  const makeBody = (includeThinking) =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: 2048,
        responseMimeType: "application/json",
        ...(includeThinking ? { thinkingConfig } : {}),
      },
    });

  const callWithTimeout = async (includeThinking) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      return await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: makeBody(includeThinking),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await callWithTimeout(true);
  if (res.status === 400) {
    res = await callWithTimeout(false);
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!rawText) throw new Error("Gemini API 回傳空白內容");

  const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const parsed = JSON.parse(cleaned);
  const clamp25 = (v) => Math.max(0, Math.min(25, Math.round(Number(v) || 0)));
  const core_accuracy = clamp25(parsed.core_accuracy);
  const feynman_clarity = clamp25(parsed.feynman_clarity);
  const personal_link = clamp25(parsed.personal_link);
  const logic_depth = clamp25(parsed.logic_depth);
  const total_score_100 = core_accuracy + feynman_clarity + personal_link + logic_depth;

  return {
    core_accuracy,
    feynman_clarity,
    personal_link,
    logic_depth,
    total_score_100,
    polished_note: String(parsed.polished_note || "").trim(),
    strength: String(parsed.strength || "").trim(),
    weakness: String(parsed.weakness || "").trim(),
    next_action: String(parsed.next_action || card.action || "").trim(),
  };
}

async function sendFollowupMessage(appId, token, payload) {
  const { flags: _ignoredFlags, ...patchPayload } = payload || {};
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patchPayload),
  });
  if (!res.ok) {
    // 若 @original 編輯失敗，備援改用 POST follow-up
    const fallbackUrl = `https://discord.com/api/v10/webhooks/${appId}/${token}`;
    await fetch(fallbackUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }
}

async function handleFeynmanButton(interaction, env, roundId, idxStr) {
  const idx = Number(idxStr);
  const round = await getKVJson(env.QUIZ_KV, `feynman_round:${roundId}`);
  if (!round) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 找不到這場費曼練習（可能已過期），請輸入 `/feynman` 查看最新場次。", flags: EPHEMERAL_FLAG },
    });
  }
  const card = round.cards.find((c) => Number(c.index) === idx);
  if (!card) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 找不到這張卡片資料。", flags: EPHEMERAL_FLAG },
    });
  }

  const title = `第 ${idx} 張｜${card.card_title}`.slice(0, 45);
  return jsonResponse({
    type: RESPONSE_TYPE.MODAL,
    data: {
      custom_id: `feynmodal:${roundId}:${idx}`,
      title,
      components: [
        {
          type: 1,
          components: [
            {
              type: 4, // TEXT_INPUT
              custom_id: "answer_text",
              style: 2, // PARAGRAPH
              label: "用白話講 20～40 秒（可點手機麥克風語音轉文字）",
              placeholder: card.prompt.slice(0, 95),
              required: true,
              min_length: 8,
              max_length: 1500,
            },
          ],
        },
      ],
    },
  });
}

async function processFeynmanSubmission(interaction, env, roundId, idx, userAnswer) {
  const appId = interaction.application_id;
  const token = interaction.token;
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);

  try {
    const round = await getKVJson(env.QUIZ_KV, `feynman_round:${roundId}`);
    if (!round) {
      await sendFollowupMessage(appId, token, {
        content: "⚠️ 找不到這場費曼練習資料，請改用 `/feynman` 查看最新場次。",
        flags: EPHEMERAL_FLAG,
      });
      return;
    }
    const card = round.cards.find((c) => Number(c.index) === idx);
    if (!card) {
      await sendFollowupMessage(appId, token, {
        content: "⚠️ 找不到這張卡片資料。",
        flags: EPHEMERAL_FLAG,
      });
      return;
    }

    const result = await callGeminiFeynmanCoach(env, card, userAnswer);

    // 嚴格分級制（滿分 100）：不再「有講就給分」
    const s100 = result.total_score_100;
    let tierLabel = "❌ 未通過（需重講）";
    let basePts = 0;
    let passed = false;
    let solid = false;
    let embedColor = 0xEF4444;
    if (s100 >= 85) {
      tierLabel = "🔥 大師級輸出";
      basePts = 30;
      passed = true;
      solid = true;
      embedColor = 0x10B981;
    } else if (s100 >= 70) {
      tierLabel = "🟢 紮實內化";
      basePts = 20;
      passed = true;
      solid = true;
      embedColor = 0x10B981;
    } else if (s100 >= 50) {
      tierLabel = "🟡 勉強過關";
      basePts = 10;
      passed = true;
      embedColor = 0xF59E0B;
    }

    // 追蹤每張卡最高分（可重講補分差！只有達標 >=50 才算完成，全制霸需 4 張皆 >=70）
    const progKey = `feynman_prog:${roundId}:${userId}`;
    const prog = (await getKVJson(env.QUIZ_KV, progKey, null)) || { done: [], best_scores: {}, best_pts: {}, bonus_awarded: false };
    if (!prog.best_scores) prog.best_scores = {};
    if (!prog.best_pts) prog.best_pts = {};
    if (!Array.isArray(prog.done)) prog.done = [];

    const prevBestScore = Number(prog.best_scores[idx] || 0);
    const prevBestPts = Number(prog.best_pts[idx] || 0);
    const isNewRecord = s100 > prevBestScore;
    const deltaPts = Math.max(0, basePts - prevBestPts);

    if (passed && !prog.done.includes(idx)) prog.done.push(idx);
    if (isNewRecord) {
      prog.best_scores[idx] = s100;
      prog.best_pts[idx] = Math.max(prevBestPts, basePts);
    }

    const solidCount = round.cards.filter((c) => Number(prog.best_scores[c.index] || 0) >= 70).length;
    let allClearBonus = 0;
    if (solidCount >= round.cards.length && !prog.bonus_awarded) {
      allClearBonus = FEYNMAN_DAILY_BONUS;
      prog.bonus_awarded = true;
    }
    await env.QUIZ_KV.put(progKey, JSON.stringify(prog), { expirationTtl: 60 * 60 * 24 * 14 });

    // 更新個人戰績與連勝（只有「通過 >= 50 分」才計入連勝與答題數；重講破紀錄可補差額分數）
    const profileKey = `user:${userId}`;
    const profile = ensureProfile(await getKVJson(env.QUIZ_KV, profileKey, null), displayName);
    const weekId = getCurrentTaiwanWeekId();
    const todayStr = getCurrentTaiwanDateStr();
    let streakBonus = 0;
    let totalAdd = deltaPts + allClearBonus;

    if (passed) {
      if (profile.last_quiz_date !== todayStr) {
        const d = diffDays(profile.last_quiz_date, todayStr);
        profile.streak = d === 1 ? (profile.streak || 0) + 1 : 1;
        profile.max_streak = Math.max(profile.max_streak || 0, profile.streak);
        profile.last_quiz_date = todayStr;
        streakBonus = calcStreakBonus(profile.streak);
        totalAdd += streakBonus;
      }
      if (prevBestPts === 0) {
        profile.total_answered = (profile.total_answered || 0) + 1;
        if (solid) profile.total_correct = (profile.total_correct || 0) + 1;
        profile.feynman_count = (profile.feynman_count || 0) + 1;
      } else if (solid && prevBestScore < 70) {
        profile.total_correct = (profile.total_correct || 0) + 1;
      }
    }

    if (totalAdd > 0) {
      profile.total_score = (profile.total_score || 0) + totalAdd;
      if (!profile.weekly[weekId]) {
        profile.weekly[weekId] = { score: 0, answered: 0, correct: 0 };
      }
      profile.weekly[weekId].score += totalAdd;
      if (prevBestPts === 0 && passed) profile.weekly[weekId].answered += 1;
      if (solid && prevBestScore < 70) profile.weekly[weekId].correct += 1;
      await env.QUIZ_KV.put(profileKey, JSON.stringify(profile));
    }

    // 儲存去贅詞精修版個人筆記（只有分數更高或首次時更新為最佳版本）
    const notesKey = `feynman_notes:${userId}`;
    const notes = (await getKVJson(env.QUIZ_KV, notesKey, [])) || [];
    if (isNewRecord || !notes.some((n) => n.card_path === card.card_path)) {
      const newEntry = {
        date: todayStr,
        book: card.book,
        card_title: card.card_title,
        card_path: card.card_path,
        polished_note: result.polished_note,
        weakness: result.weakness,
        next_action: result.next_action,
        total_score_100: s100,
      };
      const filtered = notes.filter((n) => n.card_path !== card.card_path);
      filtered.unshift(newEntry);
      await env.QUIZ_KV.put(notesKey, JSON.stringify(filtered.slice(0, 60)));
    }

    const progressBadge = `${prog.done.length}／${round.cards.length}（紮實 ${solidCount}／${round.cards.length}）`;
    const scoreDetail = !passed
      ? `**+0 分**（未達 50 分門檻，對照下方盲點重講就能拿分！）`
      : totalAdd > 0
      ? `**+${totalAdd} 分**（${prevBestPts > 0 ? `進步補差額 +${deltaPts}` : `基礎 +${deltaPts}`}${streakBonus ? `｜連勝 +${streakBonus}` : ""}${allClearBonus ? `｜🏆全制霸 +${allClearBonus}` : ""}）`
      : `**+0 分**（未超過你這張最高分 ${prevBestScore} 分，不重複計分）`;

    const rubricLine = `核心準確 **${result.core_accuracy}/25** ｜ 白話理解 **${result.feynman_clarity}/25** ｜ 生活連結 **${result.personal_link}/25** ｜ 邏輯完整 **${result.logic_depth}/25**`;

    const fields = [
      {
        name: `📊 嚴格細項評分｜總分 ${s100} / 100（${tierLabel}）`,
        value: rubricLine,
        inline: false,
      },
      {
        name: "✨ 你的去贅詞精修版（可直接貼 Obsidian）",
        value: `>>> ${result.polished_note || "（精修失敗，請稍後再試）"}`.slice(0, 1020),
        inline: false,
      },
      {
        name: "✅ 你講對的核心",
        value: (result.strength || "方向有抓到，繼續補強細節！").slice(0, 1020),
        inline: false,
      },
      {
        name: "⚠️ 失分原因＆怎麼補到 85+ 分",
        value: (result.weakness || "暫無明顯盲點，繼續保持！").slice(0, 1020),
        inline: false,
      },
      {
        name: "🎯 明日一句話小行動",
        value: (result.next_action || card.action || "明天挑一個小情境試著應用！").slice(0, 1020),
        inline: false,
      },
    ];

    const footerText = `今日進度 ${progressBadge}｜🔥 連勝 ${profile.streak || 0} 天｜輸入 /mynotes 匯出筆記`;

    await sendFollowupMessage(appId, token, {
      content: allClearBonus ? "🎉 **太神啦！今天 4 張卡片全部達到 70+ 紮實內化，解鎖今日全制霸 +20 分！**" : undefined,
      embeds: [
        {
          title: `🤖 AI 教練批改｜${card.card_title}`,
          description: `${scoreDetail}\n📚 ${card.book}`,
          color: embedColor,
          fields,
          footer: { text: footerText },
        },
      ],
      flags: EPHEMERAL_FLAG,
    });
  } catch (err) {
    const isAbort = err?.name === "AbortError" || /aborted/i.test(String(err?.message || err));
    const msg = isAbort
      ? "⏱️ **AI 這次思考超過 25 秒超時了**（不是你的 API Key 有問題喔！）。請再試一次，或在 Cloudflare 把 `GEMINI_MODEL` 改成更快的 `gemini-3.5-flash-lite`。"
      : `⚠️ AI 批改暫時失敗了：${String(err.message || err).slice(0, 220)}`;
    await sendFollowupMessage(appId, token, {
      content: msg,
      flags: EPHEMERAL_FLAG,
    });
  }
}

async function handleFeynmanModalSubmit(interaction, env, ctx, parts) {
  const roundId = parts[1];
  const idx = Number(parts[2]);
  const rows = interaction.data?.components || [];
  let userAnswer = "";
  for (const row of rows) {
    for (const comp of row.components || []) {
      if (comp.custom_id === "answer_text") {
        userAnswer = (comp.value || "").trim();
      }
    }
  }
  if (!userAnswer) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 沒有收到你的回答文字，請再試一次。", flags: EPHEMERAL_FLAG },
    });
  }

  ctx.waitUntil(processFeynmanSubmission(interaction, env, roundId, idx, userAnswer));
  return jsonResponse({
    type: RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: { flags: EPHEMERAL_FLAG },
  });
}

async function handleFeynmanCommand(interaction, env) {
  const latest = await getKVJson(env.QUIZ_KV, "feynman:latest_round", null);
  if (!latest?.round_id) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "還沒有今天的費曼口說場次喔！晚上 20:00 自動發題後再來試試～",
        flags: EPHEMERAL_FLAG,
      },
    });
  }
  const round = await getKVJson(env.QUIZ_KV, `feynman_round:${latest.round_id}`, null);
  if (!round) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "找不到最新場次資料，請等待晚上 20:00 發題。", flags: EPHEMERAL_FLAG },
    });
  }
  const userId = getUserId(interaction);
  const prog = (await getKVJson(env.QUIZ_KV, `feynman_prog:${round.round_id}:${userId}`, null)) || { done: [] };

  const lines = round.cards.map((c) => {
    const done = prog.done.includes(c.index);
    return `${done ? "✅" : "⬜"} **第 ${c.index} 張｜${c.card_title}**\n　${c.prompt}`;
  });

  const buttons = round.cards.map((c) => ({
    type: 2,
    style: prog.done.includes(c.index) ? 2 : 3,
    label: prog.done.includes(c.index) ? `重講第 ${c.index} 張` : `🎤 講第 ${c.index} 張`,
    custom_id: `feynbtn:${round.round_id}:${c.index}`,
  }));

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [
        {
          title: `🎤 今日費曼口說進度（${prog.done.length}／${round.cards.length}）｜${round.date}`,
          description: `📚 ${round.book}\n\n${lines.join("\n\n")}`,
          color: prog.done.length >= round.cards.length ? 0x10B981 : 0x6366F1,
          footer: { text: "點下方按鈕可用手機麥克風語音轉文字｜批改僅自己可見" },
        },
      ],
      components: [{ type: 1, components: buttons.slice(0, 5) }],
      flags: EPHEMERAL_FLAG,
    },
  });
}

async function handleMyNotesCommand(interaction, env) {
  const userId = getUserId(interaction);
  const count = Math.min(20, Math.max(1, Number(getOptionValue(interaction, "count")) || 8));
  const notes = (await getKVJson(env.QUIZ_KV, `feynman_notes:${userId}`, [])) || [];
  if (!notes.length) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "你還沒有儲存的費曼精修筆記喔！先點按鈕講完第 1 張卡片，AI 就會自動幫你存進這裡～",
        flags: EPHEMERAL_FLAG,
      },
    });
  }

  const picked = notes.slice(0, count);
  let md = picked
    .map(
      (n) =>
        `### ${n.card_title}（${n.book}｜${n.date}）\n- 我的話：${n.polished_note.replace(/\n+/g, " ")}\n- 小行動：${n.next_action}`
    )
    .join("\n\n");

  if (md.length > 1800) {
    md = md.slice(0, 1790) + "\n…（篇幅上限，可調小 count 再匯出）";
  }

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: `📒 **你最近的 ${picked.length} 張《巨人筆記》（共累計 ${notes.length} 張，直接全選複製貼進 Obsidian 就能用！）**\n\`\`\`markdown\n${md}\n\`\`\``,
      flags: EPHEMERAL_FLAG,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "discord-study-quiz-worker",
        version: "4.0",
        feynman: true,
        gemini_configured: Boolean((env.GEMINI_API_KEY || "").trim()),
      });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/board")) {
      return new Response(BOARD_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (request.method === "GET" && url.pathname === "/api/board") {
      return handleBoardApi(env);
    }

    if (request.method === "POST" && url.pathname === "/admin/register-round") {
      return handleAdminRegisterRound(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/sync-questions") {
      return handleAdminSyncQuestions(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/sync-feynman-cards") {
      return handleAdminSyncFeynmanCards(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/register-feynman-round") {
      return handleAdminRegisterFeynmanRound(request, env);
    }

    if (request.method === "GET" && url.pathname === "/admin/leaderboard") {
      return handleAdminLeaderboard(request, env);
    }

    if (request.method === "POST" && (url.pathname === "/" || url.pathname === "/interactions")) {
      const rawBody = await request.text();
      const isValid = await verifyDiscordSignature(request, rawBody, env.DISCORD_PUBLIC_KEY);
      if (!isValid) return new Response("Invalid request signature", { status: 401 });

      const interaction = JSON.parse(rawBody);

      if (interaction.type === INTERACTION_TYPE.PING) {
        return jsonResponse({ type: RESPONSE_TYPE.PONG });
      }

      if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
        const name = interaction.data?.name;
        if (name === "feynman") return handleFeynmanCommand(interaction, env);
        if (name === "mynotes") return handleMyNotesCommand(interaction, env);
        if (name === "rank") return handleRankCommand(env);
        if (name === "me") return handleMeCommand(interaction, env);
        if (name === "practice") return handlePracticeCommand(interaction, env);
        if (name === "wrong") return handleWrongCommand(interaction, env);
        if (name === "duel") return handleDuelCommand(interaction, env);
        return jsonResponse({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "未知的指令。", flags: EPHEMERAL_FLAG },
        });
      }

      if (interaction.type === INTERACTION_TYPE.MODAL_SUBMIT) {
        const customId = interaction.data?.custom_id || "";
        const parts = customId.split(":");
        if (parts[0] === "feynmodal" && parts.length === 3) {
          return handleFeynmanModalSubmit(interaction, env, ctx, parts);
        }
        return jsonResponse({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "⚠️ 無法辨識這個表單，請稍後再試。", flags: EPHEMERAL_FLAG },
        });
      }

      if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
        const customId = interaction.data?.custom_id || "";
        const parts = customId.split(":");
        if (parts[0] === "feynbtn" && parts.length === 3) {
          return handleFeynmanButton(interaction, env, parts[1], parts[2]);
        }
        if (parts[0] === "quiz" && parts.length === 4) {
          return handleOfficialQuizButton(interaction, env, parts);
        }
        if (parts[0] === "priv" && parts.length === 4) {
          return handlePrivateQuizButton(interaction, env, parts);
        }
        if (parts[0] === "duelstart" && parts.length === 2) {
          return handleDuelStartButton(interaction, env, parts[1]);
        }
        if (parts[0] === "duelans" && parts.length === 4) {
          return handleDuelAnswerButton(interaction, env, parts);
        }
        if (parts[0] === "duelcheck" && parts.length === 2) {
          return handleDuelCheckButton(interaction, env, parts[1]);
        }
        return jsonResponse({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "⚠️ 無法辨識這個按鈕，請稍後再試。", flags: EPHEMERAL_FLAG },
        });
      }

      return jsonResponse({ error: "Unhandled interaction type" }, 400);
    }

    return new Response("Not Found", { status: 404 });
  },
};
