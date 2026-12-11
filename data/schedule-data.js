"use strict";

const ScheduleData = (() => {
  const eventYear = 2027;
  const dayMs = 86400000;
  const jstOffset = 9 * 3600000;
  const eventDays = [9, 10, 11].map((date) => Date.UTC(eventYear, 0, date) - jstOffset);
  const weekdays = "日月火水木金土";
  const dayFormatter = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric" });
  const days = new Map(eventDays.map((day) => [dayFormatter.format(day), day]));
  const required = ["day", "kind", "start", "end", "name", "title", "style", "hardware", "est", "setup"];
  const rowLines = new WeakMap();

  function issue(line, column, reason) {
    return new Error(line + "行目・" + column + "列: " + reason);
  }

  function readCsv(source) {
    const input = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const rows = [];
    let line = 1, rowLine = 1, row = [], field = "", quoted = false, closed = false;
    for (let i = 0; i <= input.length; i++) {
      const char = input[i];
      if (quoted) {
        if (char === '"' && input[i + 1] === '"') {
          field += '"';
          i++;
        } else if (char === '"') {
          quoted = false;
          closed = true;
        } else if (char === undefined) {
          throw issue(rowLine, rows[0]?.[row.length] || row.length + 1, "引用符が閉じていません");
        } else {
          field += char;
          if (char === "\n") line++;
        }
      } else if (char === "," || char === "\n" || char === undefined) {
        row.push(field);
        field = "";
        closed = false;
        if (char !== ",") {
          if (row.some((cell) => cell.trim())) {
            rowLines.set(row, rowLine);
            rows.push(row);
          }
          row = [];
          rowLine = ++line;
        }
      } else if (char === '"' && !field && !closed) {
        quoted = true;
      } else if (char === '"' || (closed && char.trim())) {
        throw issue(line, rows[0]?.[row.length] || row.length + 1, "引用符の位置が不正です");
      } else if (!closed) {
        field += char;
      }
    }
    return rows;
  }

  function readSchedule([header, ...rows], minimum = {}) {
    const columns = header?.map((cell) => cell.trim()) ?? [];
    const missing = required.filter((field) => !columns.includes(field));
    if (missing.length) throw issue(1, missing.join(", "), "必須の列がありません");
    if (new Set(columns).size !== columns.length) throw issue(1, "見出し", "重複する列があります");

    const slots = [];
    const notices = [];
    const explicitIds = new Set();
    let overrideLine;
    const counts = Object.fromEntries([...days.keys()].map((day) => [day, 0]));
    const clock = (value, line, field) => {
      const parts = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
      if (!parts) throw issue(line, field, "時刻を HH:MM の形で入力してください");
      return (Number(parts[1]) * 60 + Number(parts[2])) * 60000;
    };
    rows.forEach((row, index) => {
      const line = rowLines.get(row) ?? index + 2;
      if (row.length !== columns.length) throw issue(line, "全", "列数が見出しと一致しません");
      const slot = Object.fromEntries([...required, "description", "links"].map((field) => [field, row[columns.indexOf(field)] || ""]));
      if (slot.kind === "notice") {
        if (!slot.title.trim()) throw issue(line, "title", "お知らせの見出しが空です");
        notices.push({ title: slot.title, description: slot.description });
        return;
      }
      if (!["採用", "運営枠", "時間外"].includes(slot.kind)) throw issue(line, "kind", "区分が不正です");
      if (!slot.title.trim() && slot.kind !== "運営枠") throw issue(line, "title", "枠名が空です");
      const date = /^(1\/(?:9|10|11))(?:(?:\(([日月火水木金土])\))|(?:（([日月火水木金土])）))?$/.exec(slot.day);
      if (!date) throw issue(line, "day", "開催日を入力してください");
      const day = days.get(date[1]);
      const weekday = date[2] || date[3];
      if (weekday && weekday !== weekdays[new Date(day + jstOffset).getUTCDay()]) throw issue(line, "day", "曜日が日付と一致しません");
      const from = day + clock(slot.start, line, "start");
      const end = day + clock(slot.end, line, "end");
      if (end === from) throw issue(line, "end", "開始と終了が同じです");
      const now = row[columns.indexOf("now")]?.trim() ?? "";
      if (now && now !== "1") throw issue(line, "now", "空欄または 1 を入力してください");
      if (now && overrideLine) throw issue(line, "now", overrideLine + "行目にも 1 があります");
      if (now) overrideLine = line;
      const id = row[columns.indexOf("id")]?.trim() ?? "";
      if (id && (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(id) || explicitIds.has(id))) {
        throw issue(line, "id", "重複しない半角英小文字・数字・ハイフンを指定してください");
      }
      if (id) explicitIds.add(id);
      counts[date[1]]++;
      slots.push({ ...slot, id, now: now === "1", start: slot.start.padStart(5, "0"), end: slot.end.padStart(5, "0"), day, from, until: end < from ? end + dayMs : end, line });
    });
    slots.sort((a, b) => a.from - b.from || a.line - b.line);
    for (let i = 1; i < slots.length; i++) {
      const prior = slots[i - 1], slot = slots[i];
      if (prior.until > slot.from) throw issue(slot.line, "start/end", prior.line + "行目と重複または時間が重なります");
    }
    for (const [day, count] of Object.entries(counts)) {
      if (count < Math.max(1, minimum[day] || 0)) {
        throw issue(rowLines.get(rows.at(-1)) ?? rows.length + 1, "day", day + " の枠が不足しています (" + count + "枠)");
      }
    }
    return { slots, notices, counts };
  }

  async function fetchCsv(url, minimum, fetcher = fetch, timeoutMs = 10000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(url, { credentials: "omit", cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("CSV を取得できません (HTTP " + response.status + ")");
      const csv = await response.text();
      return { csv, checkedAt: new Date().toISOString(), ...readSchedule(readCsv(csv), minimum) };
    } finally {
      clearTimeout(timeout);
    }
  }

  return { dayMs, jstOffset, eventDays, weekdays, dayFormatter, readCsv, readSchedule, fetchCsv };
})();

if (typeof module === "object" && module.exports) module.exports = ScheduleData;

