/**
 * Discord 讀書卡片小測驗＋遊戲化排行榜 Cloudflare Worker（交卷制：全部答完一次公布成績與逐題解析）
 *
 * 綁定需求（在 Cloudflare Workers 設定中綁定）：
 *   KV Namespace: QUIZ_KV
 *   Secrets / Env Vars:
 *     - DISCORD_PUBLIC_KEY : Discord Application 的 Public Key（一般資訊頁）
 *     - ADMIN_SECRET       : 自訂一串長亂數密碼（與 GitHub Secrets 的 QUIZ_ADMIN_SECRET 一致）
 */

const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
};

const RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
};

const EPHEMERAL_FLAG = 64;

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
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToUint8Array(signature),
      message
    );
  } catch {
    return false;
  }
}

/** 取得台灣時間（UTC+8）目前的 ISO 週別（例如 2026-W51） */
function getCurrentTaiwanWeekId(now = new Date()) {
  const twMs = now.getTime() + 8 * 60 * 60 * 1000;
  const d = new Date(twMs);
  const utcDay = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - utcDay);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/** 計算兩個 YYYY-MM-DD 日期相差天數（b - a） */
function diffDays(dateStrA, dateStrB) {
  if (!dateStrA || !dateStrB) return 999;
  const a = Date.parse(`${dateStrA}T00:00:00Z`);
  const b = Date.parse(`${dateStrB}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 999;
  return Math.round((b - a) / 86400000);
}

/** 連勝天數額外加分：第 3 天起 +5、第 7 天起 +10（上限 +10） */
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

async function getKVJson(kv, key, fallback = null) {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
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
      return `${prefix} **${item.name}** — **${item.score} 分**（正確率 ${rate}%${streakText}）`;
    })
    .join("\n");
}

/** 組合「全部答完交卷」的完整成績單與逐題解析 Embed（僅自己可見） */
function buildScorecardEmbed(round, prog, profile, weekId, isReplay = false) {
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
    summaryLines.push(`🔥 **連續答題第 ${streak} 天！額外獎勵 +${streakBonus} 分**（本次共獲得 **+${totalEarned} 分**）`);
  }
  if (profile) {
    summaryLines.push(`📊 本週積分：**${wStats.score} 分**｜歷史總分：**${totalScore} 分**｜🔥 連勝：**${streak} 天**`);
  }

  const fields = round.questions.map((q) => {
    const qKey = String(q.q_index);
    const chosen = prog.answers?.[qKey] || "-";
    const ok = chosen === q.answer;
    const statusIcon = ok ? "✅" : "❌";
    const fieldValue = [
      `💡 **解析**：${q.explanation}`,
      `📖 *來源：${q.book}〈${q.card_title}〉*`,
    ].join("\n");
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
    footer: { text: "回覆僅自己可見｜輸入 /rank 看排行榜、/me 看個人詳細戰績" },
  };
}

async function handleQuizButton(interaction, env) {
  const customId = interaction.data?.custom_id || "";
  const parts = customId.split(":");
  // 格式：quiz:<round_id>:<q_index>:<choice>
  if (parts.length !== 4 || parts[0] !== "quiz") {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: "⚠️ 無法辨識這個按鈕，請稍後再試。", flags: EPHEMERAL_FLAG },
    });
  }

  const [, roundId, qIndexStr, choice] = parts;
  const qIndex = Number(qIndexStr);
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);

  const round = await getKVJson(env.QUIZ_KV, `round:${roundId}`);
  if (!round || !Array.isArray(round.questions)) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: "⏰ 這份測驗已過期封存囉！歡迎挑戰最新的每日測驗。",
        flags: EPHEMERAL_FLAG,
      },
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

  // 已經交卷過 → 直接重播完整成績單與每題解析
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

  // 超過作答截止時間 → 不計分，但直接顯示該題對錯與解析方便複習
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

  // 這一題已經鎖定過（尚未全部答完）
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

  // 記錄本題作答
  prog.answers[qIndexStr] = choice;
  const answeredCount = Object.keys(prog.answers).length;

  // 還沒答完所有題目 → 先鎖定並提示進度，不提前洩漏答案
  if (answeredCount < totalQ) {
    await env.QUIZ_KV.put(progKey, JSON.stringify(prog), {
      expirationTtl: 60 * 60 * 24 * 30,
    });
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

  // 全部答完 → 正式交卷！計算本輪分數、連勝加分、更新週榜與總榜
  let correctCount = 0;
  for (const q of round.questions) {
    if (prog.answers[String(q.q_index)] === q.answer) {
      correctCount += 1;
    }
  }

  const ptsPerQ = round.points_per_question || (round.is_weekend ? 20 : 10);
  const basePoints = correctCount * ptsPerQ;

  const profile = existingProfile || {
    name: displayName,
    total_score: 0,
    total_answered: 0,
    total_correct: 0,
    streak: 0,
    max_streak: 0,
    last_quiz_date: "",
    weekly: {},
  };
  profile.name = displayName;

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

  if (!profile.weekly) profile.weekly = {};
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

  prog.submitted = true;
  prog.correctCount = correctCount;
  prog.basePoints = basePoints;
  prog.streakBonus = streakBonus;
  prog.totalEarned = totalEarned;
  prog.submittedAt = nowMs;

  const [totalLb, weekLb] = await Promise.all([
    getKVJson(env.QUIZ_KV, "lb:total", {}),
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
  ]);

  totalLb[userId] = {
    name: displayName,
    score: profile.total_score,
    answered: profile.total_answered,
    correct: profile.total_correct,
    streak: profile.streak,
  };
  weekLb[userId] = {
    name: displayName,
    score: wStats.score,
    answered: wStats.answered,
    correct: wStats.correct,
    streak: profile.streak,
  };

  await Promise.all([
    env.QUIZ_KV.put(progKey, JSON.stringify(prog), {
      expirationTtl: 60 * 60 * 24 * 30,
    }),
    env.QUIZ_KV.put(userKey, JSON.stringify(profile)),
    env.QUIZ_KV.put("lb:total", JSON.stringify(totalLb)),
    env.QUIZ_KV.put(`lb:week:${weekId}`, JSON.stringify(weekLb), {
      expirationTtl: 60 * 60 * 24 * 60,
    }),
  ]);

  return jsonResponse({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      flags: EPHEMERAL_FLAG,
      embeds: [buildScorecardEmbed(round, prog, profile, weekId, false)],
    },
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
          footer: { text: "輸入 /me 可查看個人專屬戰績與連勝紀錄（僅自己可見）" },
        },
      ],
    },
  });
}

async function handleMeCommand(interaction, env) {
  const userId = getUserId(interaction);
  const displayName = getDisplayName(interaction);
  const weekId = getCurrentTaiwanWeekId();

  const [profile, weekLb, totalLb] = await Promise.all([
    getKVJson(env.QUIZ_KV, `user:${userId}`),
    getKVJson(env.QUIZ_KV, `lb:week:${weekId}`, {}),
    getKVJson(env.QUIZ_KV, "lb:total", {}),
  ]);

  if (!profile) {
    return jsonResponse({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: `👋 嗨 **${displayName}**！你還沒有交卷紀錄喔，快去點選今天的 A/B/C/D 測驗按鈕完成全部題目開始累積積分吧！`,
        flags: EPHEMERAL_FLAG,
      },
    });
  }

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
              name: "🔥 連勝紀錄（Streak）",
              value: `目前連勝：**${profile.streak || 0} 天**｜最高紀錄：**${profile.max_streak || 0} 天**\n*(連勝第 3 天起每日 +5 分、第 7 天起每日 +10 分)*`,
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
  if (!checkAdminAuth(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  const body = await request.json();
  if (!body.round_id || !Array.isArray(body.questions) || body.questions.length === 0) {
    return jsonResponse({ error: "Missing required fields: round_id, questions" }, 400);
  }
  await env.QUIZ_KV.put(`round:${body.round_id}`, JSON.stringify(body), {
    expirationTtl: 60 * 60 * 24 * 30,
  });
  return jsonResponse({ ok: true, round_id: body.round_id, count: body.questions.length });
}

async function handleAdminLeaderboard(request, env) {
  if (!checkAdminAuth(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "discord-study-quiz-worker" });
    }

    if (request.method === "POST" && url.pathname === "/admin/register-round") {
      return handleAdminRegisterRound(request, env);
    }

    if (request.method === "GET" && url.pathname === "/admin/leaderboard") {
      return handleAdminLeaderboard(request, env);
    }

    if (request.method === "POST" && (url.pathname === "/" || url.pathname === "/interactions")) {
      const rawBody = await request.text();
      const isValid = await verifyDiscordSignature(request, rawBody, env.DISCORD_PUBLIC_KEY);
      if (!isValid) {
        return new Response("Invalid request signature", { status: 401 });
      }

      const interaction = JSON.parse(rawBody);

      if (interaction.type === INTERACTION_TYPE.PING) {
        return jsonResponse({ type: RESPONSE_TYPE.PONG });
      }

      if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
        const name = interaction.data?.name;
        if (name === "rank") return handleRankCommand(env);
        if (name === "me") return handleMeCommand(interaction, env);
        return jsonResponse({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: "未知的指令。", flags: EPHEMERAL_FLAG },
        });
      }

      if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
        return handleQuizButton(interaction, env);
      }

      return jsonResponse({ error: "Unhandled interaction type" }, 400);
    }

    return new Response("Not Found", { status: 404 });
  },
};
