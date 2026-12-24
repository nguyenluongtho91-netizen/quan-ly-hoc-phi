(() => {
  const STORAGE_KEY = "thay_tho_hoc_phi_v1";
  const PENDING_SYNC_KEY = "thay_tho_hoc_phi_pending_v1";
  const FIREBASE_BASE = "https://apphoahoc-191e9-default-rtdb.asia-southeast1.firebasedatabase.app";
  const FIREBASE_PREFIX = "363h6dgkbshim8ys";
  const FIREBASE_APP_URL = `${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/tuition_app.json`;
  const FIREBASE_CLASSES_URL = `${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/classes.json`;
  const FIREBASE_NOTICE_URL = `${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/tuition_notices.json`;

  let syncDebounceTimer = null;
  let isPushing = false;
  let pushQueued = false;
  let isPulling = false;
  let lastSyncedPayloadHash = "";
  let lastErrorToastAt = 0;
  let lastSyncStatus = { cls: "syncing", text: "Đang kết nối Cloud..." };

  function setSyncBadge(cls, text) {
    lastSyncStatus = { cls, text };
    const dot = $("#syncStatusBadge .dot");
    const txt = $("#syncStatusText");
    if (dot) dot.className = "dot " + cls;
    if (txt) txt.textContent = text;
  }

  function parseRecordTs(rec) {
    if (!rec || !rec.updatedAt) return 0;
    const t = Date.parse(rec.updatedAt);
    return Number.isFinite(t) ? t : 0;
  }

  function isRecordPaidOrEdited(rec) {
    if (!rec) return false;
    return Number(rec.amountPaid || 0) > 0 || Boolean(rec.paidDate) || Number(rec.adjustment || 0) !== 0 || (rec.note && rec.note.trim() !== "") || rec.manualSessions !== null && rec.manualSessions !== undefined;
  }

  function mergeTuitionMaps(localTuition, remoteTuition) {
    const merged = {};
    const months = new Set([
      ...Object.keys(localTuition || {}),
      ...Object.keys(remoteTuition || {})
    ]);
    let localWonAny = false;
    for (const m of months) {
      const lm = (localTuition && localTuition[m]) || {};
      const rm = (remoteTuition && remoteTuition[m]) || {};
      const sids = new Set([...Object.keys(lm), ...Object.keys(rm)]);
      merged[m] = {};
      for (const sid of sids) {
        const lRec = lm[sid];
        const rRec = rm[sid];
        if (lRec && !rRec) {
          merged[m][sid] = lRec;
          if (isRecordPaidOrEdited(lRec)) localWonAny = true;
        } else if (!lRec && rRec) {
          merged[m][sid] = rRec;
        } else if (lRec && rRec) {
          const lPaid = Number(lRec.amountPaid || 0);
          const rPaid = Number(rRec.amountPaid || 0);
          const lHasPaid = lPaid > 0 || Boolean(lRec.paidDate);
          const rHasPaid = rPaid > 0 || Boolean(rRec.paidDate);
          const lTs = parseRecordTs(lRec);
          const rTs = parseRecordTs(rRec);

          // Không bao giờ để bản ghi chưa thu ghi đè mất bản ghi đã thu (trừ khi cố ý xóa tiền ở modal)
          if (lHasPaid && !rHasPaid && !(rRec.clearedPaid && rTs > lTs)) {
            merged[m][sid] = lRec;
            localWonAny = true;
          } else if (rHasPaid && !lHasPaid && !(lRec.clearedPaid && lTs > rTs)) {
            merged[m][sid] = rRec;
          } else if (lTs > rTs) {
            merged[m][sid] = lRec;
            localWonAny = true;
          } else if (rTs > lTs) {
            merged[m][sid] = rRec;
          } else {
            if (lPaid > rPaid) {
              merged[m][sid] = lRec;
              localWonAny = true;
            } else {
              merged[m][sid] = rRec;
            }
          }
        }
      }
    }
    return { merged, localWonAny };
  }

  async function patchTuitionRecordToCloud(month, sid, rec) {
    if (!month || !sid || !rec) return;
    try {
      rec.updatedAt = rec.updatedAt || new Date().toISOString();
      const url = `${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/tuition_app/tuition/${encodeURIComponent(month)}/${encodeURIComponent(sid)}.json`;
      const res = await fetch(url, {
        method: "PUT",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rec)
      });
      if (!res.ok) {
        throw new Error("HTTP " + res.status);
      }
      fetch(`${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/tuition_app/updatedAt.json`, {
        method: "PUT",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(rec.updatedAt)
      }).catch(() => { });
      if (state.config.reminder) {
        publishTuitionNotices(true);
      }
      if (!syncDebounceTimer && !isPushing) {
        setSyncBadge("online", "Đã đồng bộ Cloud");
      }
    } catch (e) {
      setPendingSync(true);
      setSyncBadge("offline", "Chờ đồng bộ Cloud");
    }
  }

  function hasPendingSync() {
    return localStorage.getItem(PENDING_SYNC_KEY) === "1";
  }

  function setPendingSync(flag) {
    if (flag) {
      localStorage.setItem(PENDING_SYNC_KEY, "1");
    } else {
      localStorage.removeItem(PENDING_SYNC_KEY);
    }
  }

  function getPayloadSnapshot() {
    return {
      config: {
        rates: state.config.rates,
        schedules: state.config.schedules || {},
        reminder: state.config.reminder || null,
        deletedStudentIds: Array.isArray(state.config.deletedStudentIds) ? state.config.deletedStudentIds : [],
        deletedSessionIds: Array.isArray(state.config.deletedSessionIds) ? state.config.deletedSessionIds : []
      },
      students: state.students,
      sessions: state.sessions,
      tuition: state.tuition
    };
  }

  function computePayloadHash(payload) {
    return JSON.stringify({
      rates: (payload.config && payload.config.rates) || {},
      schedules: (payload.config && payload.config.schedules) || {},
      reminder: (payload.config && payload.config.reminder) || null,
      deletedStudentIds: (payload.config && payload.config.deletedStudentIds) || [],
      deletedSessionIds: (payload.config && payload.config.deletedSessionIds) || [],
      students: payload.students || [],
      sessions: payload.sessions || {},
      tuition: payload.tuition || {}
    });
  }

  function scheduleAutoPush() {
    setPendingSync(true);
    const dot = $("#syncStatusBadge .dot");
    const txt = $("#syncStatusText");
    if (dot) dot.className = "dot syncing";
    if (txt) txt.textContent = "Đang đồng bộ ngay...";
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      pushToGoogleSheets(true);
    }, 50);
  }

  let state = loadState();

  function purgeRemovedStudents(targetState) {
    if (!targetState) return false;
    let changed = false;
    const removedIds = new Set(["8004"]);
    const deletedList = (targetState.config && Array.isArray(targetState.config.deletedStudentIds))
      ? targetState.config.deletedStudentIds
      : [];
    deletedList.forEach((id) => {
      if (id) {
        removedIds.add(String(id));
        removedIds.add(String(id).trim().toUpperCase());
      }
    });
    if (Array.isArray(targetState.students)) {
      const before = targetState.students.length;
      targetState.students = targetState.students.filter((s) => {
        const sId = String(s.id || "");
        const isTarget =
          removedIds.has(sId) ||
          removedIds.has(sId.trim().toUpperCase()) ||
          (s.name && s.name.trim().toLowerCase() === "nguyễn hoàng thanh tâm");
        if (isTarget) removedIds.add(s.id);
        return !isTarget;
      });
      if (targetState.students.length !== before) changed = true;
    }
    const deletedSessSet = new Set(
      (targetState.config && Array.isArray(targetState.config.deletedSessionIds))
        ? targetState.config.deletedSessionIds
        : []
    );
    if (targetState.sessions) {
      for (const m of Object.keys(targetState.sessions)) {
        const mObj = targetState.sessions[m] || {};
        for (const cls of Object.keys(mObj)) {
          let list = mObj[cls] || [];
          if (deletedSessSet.size > 0) {
            const beforeSessLen = list.length;
            list = list.filter((sess) => !deletedSessSet.has(sess.id));
            if (list.length !== beforeSessLen) {
              mObj[cls] = list;
              changed = true;
            }
          }
          for (const sess of list) {
            if (Array.isArray(sess.presentIds)) {
              const beforeLen = sess.presentIds.length;
              sess.presentIds = sess.presentIds.filter((id) => !removedIds.has(id));
              if (sess.presentIds.length !== beforeLen) changed = true;
            }
          }
        }
      }
    }
    if (targetState.tuition) {
      for (const m of Object.keys(targetState.tuition)) {
        const mTui = targetState.tuition[m];
        if (mTui) {
          for (const rid of removedIds) {
            if (Object.prototype.hasOwnProperty.call(mTui, rid)) {
              delete mTui[rid];
              changed = true;
            }
          }
        }
      }
    }
    return changed;
  }

  const purgedOnLoad = purgeRemovedStudents(state);
  if (purgedOnLoad) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    setPendingSync(true);
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const students = Array.isArray(parsed.students) ? parsed.students : structuredClone(DEFAULT_APP_DATA.students);
        // Nếu đang dùng dữ liệu cũ (chưa có mã HS mới dạng 6001/7001/8001...), nâng cấp sang bộ 145 HS chuẩn từ bảng Excel
        const hasNewExcelRoster = students.some((s) => s.id === "6001" || s.id === "7001");
        if (!hasNewExcelRoster && DEFAULT_APP_DATA.students.some((s) => s.id === "6001")) {
          return structuredClone(DEFAULT_APP_DATA);
        }
        const cfg = { ...DEFAULT_APP_DATA.config, ...(parsed.config || {}) };
        if ((!cfg.sheetsUrl || !cfg.sheetsUrl.trim().endsWith("/exec")) && DEFAULT_APP_DATA.config.sheetsUrl) {
          cfg.sheetsUrl = DEFAULT_APP_DATA.config.sheetsUrl;
          cfg.autoSync = true;
        }
        return {
          config: cfg,
          students,
          sessions: parsed.sessions || {},
          tuition: parsed.tuition || {}
        };
      }
    } catch (e) {
      console.error("Failed to load localStorage:", e);
    }
    return structuredClone(DEFAULT_APP_DATA);
  }

  function saveState(triggerAutoSync = true) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (triggerAutoSync) {
      scheduleAutoPush();
    }
  }

  // DOM helpers
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function formatMonthVN(monthStr) {
    const [y, m] = (monthStr || "").split("-");
    return m && y ? `${parseInt(m, 10)}/${y}` : monthStr;
  }

  function buildThankYouMessage(student, month, amountPaid) {
    const mVN = formatMonthVN(month);
    const amountText = amountPaid > 0 ? ` (số tiền: ${formatVND(amountPaid)})` : "";
    return `Thầy chào quý phụ huynh ạ!\nThầy xác nhận đã nhận được học phí tháng ${mVN} của cháu ${student.name} (Lớp ${student.className})${amountText}.\nThầy trân trọng cảm ơn quý phụ huynh!`;
  }

  function buildTuitionNoticeMessage(student, selectedMonth) {
    // Gom các tháng còn nợ/chưa đóng của học sinh (sắp xếp từ cũ đến mới)
    const monthsSet = new Set([
      selectedMonth,
      ...Object.keys(state.sessions || {}),
      ...Object.keys(state.tuition || {})
    ]);
    const months = Array.from(monthsSet).filter(Boolean).sort();

    const unpaidItems = [];
    for (const m of months) {
      const rec = getTuitionRecord(m, student);
      if (rec.remaining > 0) {
        unpaidItems.push({ month: m, rec });
      }
    }

    if (unpaidItems.length === 0) {
      const curRec = getTuitionRecord(selectedMonth, student);
      unpaidItems.push({ month: selectedMonth, rec: curRec });
    }

    const totalRemaining = unpaidItems.reduce((sum, item) => sum + item.rec.remaining, 0);

    // Xác định môn học từ ghi chú (nếu có)
    const noteRaw = String(student.note || "");
    const subjectMatches = [];
    if (/toán/i.test(noteRaw)) subjectMatches.push("Toán");
    if (/hóa|hoá/i.test(noteRaw)) subjectMatches.push("Hóa");
    const subjectPart = subjectMatches.length > 0 ? ` – Môn ${subjectMatches.join(" & ")}` : "";

    const monthLines = unpaidItems
      .map(({ month, rec }) => {
        const mNum = parseInt((month.split("-")[1] || "0"), 10);
        const yNum = month.split("-")[0] || "";
        const mLabel = mNum && yNum ? `Tháng ${mNum}/${yNum}` : month;
        const sessText = rec.sessions > 0 ? ` (${rec.sessions} buổi)` : "";
        return `• ${mLabel}${sessText}: ${formatVND(rec.remaining)}`;
      })
      .join("\n");

    const now = new Date();
    const due = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const startStr = `${now.getDate()}/${now.getMonth() + 1}`;
    const endStr = `${due.getDate()}/${due.getMonth() + 1}/${due.getFullYear()}`;

    const totalLine =
      unpaidItems.length > 1
        ? `\n👉 Tổng cộng cần đóng: ${formatVND(totalRemaining)}`
        : "";

    return [
      "Thầy chào quý phụ huynh ạ!",
      "",
      `Thầy xin gửi thông báo học phí của cháu ${student.name} (Lớp ${student.className}${subjectPart}):`,
      monthLines + totalLine,
      "",
      `⏰ Thời gian hoàn thành học phí: Từ ngày ${startStr} đến hết ngày ${endStr}.`,
      "💳 Hình thức thanh toán: Chuyển khoản ngân hàng",
      "",
      "🏦 Thông tin tài khoản:",
      "• Số tài khoản: 1070493932",
      "• Chủ tài khoản: HKD Nguyễn Lương Thọ",
      "• Ngân hàng: Vietcombank",
      `• Nội dung CK: ${student.name} Lop ${student.className}`,
      "",
      "Sau khi chuyển khoản, quý phụ huynh vui lòng gửi ảnh giao dịch qua Zalo để thầy kiểm tra và xác nhận ạ.",
      "",
      "Thầy trân trọng cảm ơn quý phụ huynh!"
    ].join("\n");
  }

  function buildTuitionFollowUpMessage(student, selectedMonth) {
    const monthsSet = new Set([
      selectedMonth,
      ...Object.keys(state.sessions || {}),
      ...Object.keys(state.tuition || {})
    ]);
    const months = Array.from(monthsSet).filter(Boolean).sort();

    const unpaidItems = [];
    for (const m of months) {
      const rec = getTuitionRecord(m, student);
      if (rec.remaining > 0) unpaidItems.push({ month: m, rec });
    }
    if (unpaidItems.length === 0) {
      const curRec = getTuitionRecord(selectedMonth, student);
      unpaidItems.push({ month: selectedMonth, rec: curRec });
    }

    const totalRemaining = unpaidItems.reduce((sum, item) => sum + item.rec.remaining, 0);
    const monthLines = unpaidItems
      .map(({ month, rec }) => {
        const mNum = parseInt((month.split("-")[1] || "0"), 10);
        const yNum = month.split("-")[0] || "";
        const mLabel = mNum && yNum ? `Tháng ${mNum}/${yNum}` : month;
        const sessText = rec.sessions > 0 ? ` (${rec.sessions} buổi)` : "";
        return `• ${mLabel}${sessText}: ${formatVND(rec.remaining)}`;
      })
      .join("\n");
    const totalLine = unpaidItems.length > 1 ? `\n👉 Tổng cộng: ${formatVND(totalRemaining)}` : "";

    return [
      `Thầy chào phụ huynh cháu ${student.name} (Lớp ${student.className}) ạ!`,
      "",
      "Có thể tin nhắn trước của thầy bị trôi nên thầy xin phép nhắn lại hỏi thăm phụ huynh một chút về học phí đợt này của cháu:",
      monthLines + totalLine,
      "",
      "Không biết phụ huynh đã chuyển khoản học phí chưa? Nếu đã chuyển rồi thì phụ huynh gửi giúp thầy ảnh biên lai để thầy tiện kiểm tra và cập nhật thông tin học phí cho cháu nhé.",
      "",
      "Mong phụ huynh thông cảm. Thầy cảm ơn phụ huynh nhiều ạ!"
    ].join("\n");
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function getCurrentMonth() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  }

  function getTodayISO() {
    const now = new Date();
    return now.toISOString().slice(0, 10);
  }

  function showToast(msg, type = "") {
    const container = $("#toastContainer");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  // Core calculation helpers
  function getStudentRate(student) {
    if (student.customRate !== null && student.customRate !== "" && !isNaN(Number(student.customRate))) {
      return Number(student.customRate);
    }
    return Number(state.config.rates[student.className] || 0);
  }

  function getAttendanceCount(month, student) {
    const classSessions = (state.sessions[month] && state.sessions[month][student.className]) || [];
    let count = 0;
    for (const s of classSessions) {
      if (Array.isArray(s.presentIds) && s.presentIds.includes(student.id)) {
        count++;
      }
    }
    return count;
  }

  function formatVND(amount) {
    return (Number(amount) || 0).toLocaleString("vi-VN") + " ₫";
  }

  function getTuitionRecord(month, student) {
    const monthMap = state.tuition[month] || {};
    const rec = monthMap[student.id] || {};
    const attCount = getAttendanceCount(month, student);
    const sessions = typeof rec.manualSessions === "number" ? rec.manualSessions : attCount;
    const rate = getStudentRate(student);
    const adjustment = Number(rec.adjustment || 0);
    const expected = Math.max(0, sessions * rate + adjustment);
    const amountPaid = Number(rec.amountPaid || 0);
    const remaining = Math.max(0, expected - amountPaid);

    let status = "UNPAID";
    if (expected === 0 && amountPaid === 0) {
      status = "PENDING";
    } else if (amountPaid >= expected && expected > 0) {
      status = "PAID";
    } else if (amountPaid > 0 && amountPaid < expected) {
      status = "PARTIAL";
    } else if (amountPaid > 0 && expected === 0) {
      status = "PAID";
    }

    return {
      sessions,
      attCount,
      isManual: typeof rec.manualSessions === "number",
      rate,
      adjustment,
      expected,
      amountPaid,
      remaining,
      status,
      method: rec.method || "",
      paidDate: rec.paidDate || "",
      note: rec.note || ""
    };
  }

  function ensureTuitionRecord(month, studentId) {
    if (!state.tuition[month]) state.tuition[month] = {};
    if (!state.tuition[month][studentId]) state.tuition[month][studentId] = {};
    return state.tuition[month][studentId];
  }

  function getSelectedMonth() {
    const y = $("#yearSelect").value || String(new Date().getFullYear());
    const m = $("#monthSelect").value || String(new Date().getMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  }

  function getSelectedClass() {
    return $("#classFilter").value;
  }

  function getFilteredStudents(includeInactive = false) {
    const cls = getSelectedClass();
    return state.students.filter((s) => {
      if (!includeInactive && !s.active) return false;
      if (cls !== "ALL" && s.className !== cls) return false;
      return true;
    });
  }

  // Render everything
  function renderAll() {
    updateSyncBadge();
    renderSummary();
    renderTuitionTable();
    renderAttendance();
    renderStudentsTable();
    renderSettings();
  }

  function updateSyncBadge() {
    if (isPushing) {
      setSyncBadge("syncing", "Đang đồng bộ...");
      return;
    }
    if (hasPendingSync()) {
      setSyncBadge("syncing", "Đang chờ đồng bộ...");
      return;
    }
    if (lastSyncStatus && lastSyncStatus.text) {
      setSyncBadge(lastSyncStatus.cls, lastSyncStatus.text);
      return;
    }
    if (state.config.sheetsUrl) {
      setSyncBadge("online", "Đã kết nối Cloud");
    } else {
      setSyncBadge("offline", "Lưu cục bộ (Chưa nối Sheets)");
    }
  }

  function renderSummary() {
    const month = getSelectedMonth();
    const students = getFilteredStudents(false);

    let totalExpected = 0;
    let totalCollected = 0;
    let cashTotal = 0;
    let transferTotal = 0;
    let unpaidCount = 0;

    for (const s of students) {
      const r = getTuitionRecord(month, s);
      totalExpected += r.expected;
      totalCollected += r.amountPaid;
      if (r.method === "Tiền mặt") cashTotal += r.amountPaid;
      else if (r.method === "Chuyển khoản") transferTotal += r.amountPaid;
      if (r.status === "UNPAID" || r.status === "PARTIAL") unpaidCount++;
    }

    const totalRemaining = Math.max(0, totalExpected - totalCollected);
    const ratePct = totalExpected > 0 ? Math.min(100, Math.round((totalCollected / totalExpected) * 100)) : 0;

    $("#statExpected").textContent = formatVND(totalExpected);
    $("#statStudentCount").textContent = `${students.length} học sinh đang học`;
    $("#statCollected").textContent = formatVND(totalCollected);
    $("#statPaymentSplit").textContent = `Tiền mặt: ${formatVND(cashTotal)} • CK: ${formatVND(transferTotal)}`;
    $("#statRemaining").textContent = formatVND(totalRemaining);
    $("#statUnpaidCount").textContent = `${unpaidCount} HS chưa đóng đủ`;
    $("#statRate").textContent = `${ratePct}%`;
    $("#statRateBar").style.width = `${ratePct}%`;
  }

  function renderTuitionTable() {
    const month = getSelectedMonth();
    const tableWrap = $("#panel-tuition .table-wrap");
    const prevScrollLeft = tableWrap ? tableWrap.scrollLeft : 0;
    const search = ($("#tuitionSearch").value || "").trim().toLowerCase();
    const searchNoAccent = removeAccents(search);
    const statusFilter = $("#tuitionStatusFilter").value;
    const students = getFilteredStudents(false).filter((s) => {
      if (search) {
        const nameLower = s.name.toLowerCase();
        const nameNoAccent = removeAccents(s.name);
        const idLower = String(s.id || "").toLowerCase();
        if (!nameLower.includes(search) && !nameNoAccent.includes(searchNoAccent) && !idLower.includes(search)) return false;
      }
      const r = getTuitionRecord(month, s);
      if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
      return true;
    });

    const tbody = $("#tuitionTableBody");
    if (students.length === 0) {
      tbody.innerHTML = `<tr><td colspan="12" style="text-align:center;color:#64748b;padding:24px;">Không có học sinh nào phù hợp bộ lọc.</td></tr>`;
      return;
    }

    tbody.innerHTML = students
      .map((s, idx) => {
        const r = getTuitionRecord(month, s);
        const statusBadge =
          r.status === "PAID"
            ? `<span class="badge badge-paid">Đã đóng</span>`
            : r.status === "PARTIAL"
              ? `<span class="badge badge-partial">Còn nợ</span>`
              : r.status === "PENDING"
                ? `<span class="badge badge-inactive">Chưa có buổi</span>`
                : `<span class="badge badge-unpaid">Chưa đóng</span>`;

        const payInfo = r.amountPaid > 0 ? `${r.method || "—"}<br><small style="color:#64748b">${r.paidDate || ""}</small>` : "—";

        const rowClass = (search ? "" : "compact-row") + " status-" + r.status.toLowerCase();
        return `
          <tr class="${rowClass}" data-sid="${s.id}">
            <td data-label="STT">${idx + 1}</td>
            <td data-label="Họ và tên"><div><span><strong>${escapeHtml(s.name)}</strong>${r.note ? `<br><small style="color:#64748b;font-weight:400">${escapeHtml(r.note)}</small>` : ""}</span><span class="badge badge-class">${s.className}</span></div></td>
            <td data-label="Lớp"><span class="badge badge-class">Lớp ${s.className}</span></td>
            <td data-label="Số buổi" class="num">
              <div class="session-stepper">
                <button type="button" class="step-btn" data-sid="${s.id}" data-delta="-1" title="Giảm 1 buổi">−</button>
                <input type="number" min="0" class="inline-session-input" data-sid="${s.id}" value="${r.sessions}" title="Số buổi (từ điểm danh: ${r.attCount})" />
                <button type="button" class="step-btn" data-sid="${s.id}" data-delta="1" title="Tăng 1 buổi">+</button>
              </div>
            </td>
            <td data-label="Đơn giá/buổi" class="num">${formatVND(r.rate)}</td>
            <td data-label="Điều chỉnh" class="num">${r.adjustment !== 0 ? formatVND(r.adjustment) : "—"}</td>
            <td data-label="Phải đóng" class="num"><strong>${formatVND(r.expected)}</strong></td>
            <td data-label="Đã đóng" class="num" style="color:var(--green);font-weight:600">${formatVND(r.amountPaid)}</td>
            <td data-label="Còn nợ" class="num" style="color:${r.remaining > 0 ? "var(--red)" : "var(--muted)"};font-weight:600">${formatVND(r.remaining)}</td>
            <td data-label="Trạng thái">${statusBadge}</td>
            <td data-label="Hình thức & Ngày">${payInfo}</td>
            <td data-label="Thao tác">
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${r.remaining > 0 ? `<button class="btn btn-success btn-sm btn-quick-pay" data-sid="${s.id}" title="Chạm để xác nhận đã thu & copy tin nhắn gửi phụ huynh">✓ Đã thu</button>` : ""}
                <button class="btn btn-outline btn-sm btn-copy-msg" data-sid="${s.id}" title="Copy tin nhắn thông báo (có STK) hoặc cảm ơn gửi phụ huynh">📋 Copy</button>
                ${r.remaining > 0 ? `<button class="btn btn-outline btn-sm btn-copy-remind" data-sid="${s.id}" title="Copy tin nhắn nhắc lại (không STK) gửi phụ huynh">💬 Nhắc PH</button>` : ""}
                <button class="btn btn-outline btn-sm btn-open-pay" data-sid="${s.id}">Chi tiết</button>
                <button class="btn btn-outline btn-sm btn-del-stu" data-sid="${s.id}" title="Xóa học sinh khỏi danh sách" style="color:var(--red);border-color:#fecaca;">🗑️</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    // Chạm vào dòng gọn trên điện thoại để mở rộng / thu gọn thẻ chi tiết
    tbody.querySelectorAll("tr.compact-row").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.closest("button, input")) return;
        tr.classList.toggle("compact-row");
      });
    });

    // Bind inline session change & +/- stepper buttons
    tbody.querySelectorAll(".inline-session-input").forEach((inp) => {
      inp.addEventListener("wheel", (e) => e.target.blur(), { passive: true });
      inp.addEventListener("change", (e) => {
        const sid = e.target.dataset.sid;
        const val = Math.max(0, parseInt(e.target.value, 10) || 0);
        const rec = ensureTuitionRecord(month, sid);
        rec.manualSessions = val;
        rec.updatedAt = new Date().toISOString();
        saveState();
        patchTuitionRecordToCloud(month, sid, rec);
        renderSummary();
        renderTuitionTable();
      });
    });

    tbody.querySelectorAll(".step-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.sid;
        const delta = parseInt(btn.dataset.delta, 10) || 0;
        const stu = state.students.find((x) => x.id === sid);
        if (!stu) return;
        const cur = getTuitionRecord(month, stu).sessions;
        const rec = ensureTuitionRecord(month, sid);
        rec.manualSessions = Math.max(0, cur + delta);
        rec.updatedAt = new Date().toISOString();
        saveState();
        patchTuitionRecordToCloud(month, sid, rec);
        renderSummary();
        renderTuitionTable();
      });
    });

    // Bind quick pay (1 chạm đã thu + tự động copy tin nhắn chào phụ huynh)
    tbody.querySelectorAll(".btn-quick-pay").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.dataset.sid;
        const stu = state.students.find((x) => x.id === sid);
        if (!stu) return;
        const r = getTuitionRecord(month, stu);
        const rec = ensureTuitionRecord(month, sid);
        rec.amountPaid = r.expected;
        delete rec.clearedPaid;
        if (!rec.method) rec.method = "Chuyển khoản";
        if (!rec.paidDate) rec.paidDate = getTodayISO();
        rec.updatedAt = new Date().toISOString();
        saveState();
        patchTuitionRecordToCloud(month, sid, rec);

        const msg = buildThankYouMessage(stu, month, rec.amountPaid);
        const copied = await copyTextToClipboard(msg);
        showToast(
          copied
            ? `✓ Đã thu của ${stu.name} & đã copy tin nhắn gửi phụ huynh!`
            : `✓ Đã thu học phí của ${stu.name}!`,
          "success"
        );
        renderSummary();
        renderTuitionTable();
      });
    });

    // Bind copy message button (Chưa đóng/Còn nợ -> thông báo đóng học phí; Đã đóng -> cảm ơn)
    tbody.querySelectorAll(".btn-copy-msg").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.dataset.sid;
        const stu = state.students.find((x) => x.id === sid);
        if (!stu) return;
        const r = getTuitionRecord(month, stu);
        const isPaid = r.status === "PAID" && r.remaining === 0;
        const msg = isPaid
          ? buildThankYouMessage(stu, month, r.amountPaid)
          : buildTuitionNoticeMessage(stu, month);
        const copied = await copyTextToClipboard(msg);
        showToast(
          copied
            ? isPaid
              ? `📋 Đã copy tin nhắn cảm ơn của ${stu.name}!`
              : `📋 Đã copy thông báo học phí (có STK) của ${stu.name}!`
            : "Không thể copy tự động!",
          copied ? "success" : "error"
        );
      });
    });

    tbody.querySelectorAll(".btn-copy-remind").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.dataset.sid;
        const stu = state.students.find((x) => x.id === sid);
        if (!stu) return;
        const msg = buildTuitionFollowUpMessage(stu, month);
        const copied = await copyTextToClipboard(msg);
        showToast(
          copied
            ? `💬 Đã copy tin nhắn nhắc phụ huynh của ${stu.name}!`
            : "Không thể copy tự động!",
          copied ? "success" : "error"
        );
      });
    });

    // Bind open modal
    tbody.querySelectorAll(".btn-open-pay").forEach((btn) => {
      btn.addEventListener("click", () => openPaymentModal(btn.dataset.sid));
    });

    // Bind delete student
    tbody.querySelectorAll(".btn-del-stu").forEach((btn) => {
      btn.addEventListener("click", () => deleteStudentById(btn.dataset.sid));
    });

    if (tableWrap) tableWrap.scrollLeft = prevScrollLeft;
  }

  const ALL_CLASSES = ["6A", "7A", "7B", "8A", "8B", "9A", "9B", "10", "11", "12"];
  // Lịch học cố định theo thứ trong tuần (0=CN, 1=T2, 2=T3, 3=T4, 4=T5, 5=T6, 6=T7)
  const WEEKLY_SCHEDULE = {
    "6A": [3, 6],      // Thứ 4, Thứ 7
    "7A": [1, 5],      // Thứ 2, Thứ 6
    "7B": [1, 5],      // Thứ 2, Thứ 6
    "8A": [4, 0],      // Thứ 5, Chủ nhật
    "8B": [6],         // Thứ 7
    "9A": [1, 5],      // Thứ 2, Thứ 6
    "9B": [1, 5],      // Thứ 2, Thứ 6
    "10": [1, 5],      // Thứ 2, Thứ 6
    "11": [2, 0],      // Thứ 3, Chủ nhật
    "12": [2, 6]       // Thứ 3, Thứ 7
  };
  const DAY_LABELS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];

  function getWeeklySchedule(cls) {
    if (state.config && state.config.schedules && Array.isArray(state.config.schedules[cls])) {
      return state.config.schedules[cls];
    }
    return WEEKLY_SCHEDULE[cls] || [];
  }

  function pruneEmptyOffScheduleSessions(monthStr) {
    if (!monthStr || !state.sessions || !state.sessions[monthStr]) return 0;
    let removed = 0;
    for (const cls of ALL_CLASSES) {
      const days = getWeeklySchedule(cls);
      const list = state.sessions[monthStr][cls];
      if (!Array.isArray(list) || days.length === 0) continue;
      const strict8B = cls === "8B" && days.length === 1 && days[0] === 6;
      const filtered = list.filter((s) => {
        const dt = new Date(s.date + "T00:00:00");
        const onSchedule = days.includes(dt.getDay());
        if (strict8B && !onSchedule) {
          if (s.id) {
            if (!Array.isArray(state.config.deletedSessionIds)) state.config.deletedSessionIds = [];
            if (!state.config.deletedSessionIds.includes(s.id)) state.config.deletedSessionIds.push(s.id);
          }
          return false;
        }
        const hasAttendance = Array.isArray(s.presentIds) && s.presentIds.length > 0;
        if (hasAttendance) return true;
        return onSchedule;
      });
      if (filtered.length !== list.length) {
        removed += list.length - filtered.length;
        state.sessions[monthStr][cls] = filtered;
      }
    }
    return removed;
  }

  function generateSessionsForMonth(monthStr, onlyIfEmpty = false) {
    const [yStr, mStr] = monthStr.split("-");
    const year = parseInt(yStr, 10);
    const monthIdx = parseInt(mStr, 10) - 1;
    if (isNaN(year) || isNaN(monthIdx)) return 0;

    if (!state.sessions[monthStr]) state.sessions[monthStr] = {};
    let created = 0;

    for (const cls of ALL_CLASSES) {
      const days = getWeeklySchedule(cls);
      if (days.length === 0) continue;
      if (!state.sessions[monthStr][cls]) state.sessions[monthStr][cls] = [];
      if (onlyIfEmpty && state.sessions[monthStr][cls].length > 0) continue;

      const d = new Date(year, monthIdx, 1);
      const deletedSessSet = new Set(Array.isArray(state.config.deletedSessionIds) ? state.config.deletedSessionIds : []);
      while (d.getMonth() === monthIdx) {
        if (days.includes(d.getDay())) {
          const iso = `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          const sessId = `S_${cls}_${iso}`;
          const exists = state.sessions[monthStr][cls].some((s) => s.date === iso);
          if (!exists && !(onlyIfEmpty && deletedSessSet.has(sessId))) {
            if (!onlyIfEmpty && deletedSessSet.has(sessId)) {
              state.config.deletedSessionIds = state.config.deletedSessionIds.filter((x) => x !== sessId);
            }
            state.sessions[monthStr][cls].push({
              id: sessId,
              date: iso,
              presentIds: []
            });
            created++;
          }
        }
        d.setDate(d.getDate() + 1);
      }
    }
    return created;
  }

  const expandedAttendanceClasses = new Set();

  function renderAttendance() {
    const month = getSelectedMonth();
    const selectedClass = getSelectedClass();
    const genBtn = $("#btnGenerateMonthSessions");
    if (genBtn) genBtn.textContent = `📅 Tạo buổi theo lịch (${formatMonthVN(month)})`;
    const container = $("#attendanceContainer");

    // Lưu vị trí cuộn ngang của từng lớp (tránh bị nhảy về Buổi 1 khi điểm danh Buổi 5, 6...)
    const savedScrollLeft = {};
    container.querySelectorAll(".attendance-class-block").forEach((block) => {
      const cls = block.dataset.cls;
      const wrap = block.querySelector(".table-wrap");
      if (cls && wrap) savedScrollLeft[cls] = wrap.scrollLeft;
    });

    const classesToShow =
      selectedClass === "ALL"
        ? ALL_CLASSES.filter(
          (cls) =>
            state.students.some((s) => s.active && s.className === cls) ||
            (state.sessions[month] && state.sessions[month][cls] && state.sessions[month][cls].length > 0)
        )
        : [selectedClass];

    container.innerHTML = classesToShow
      .map((cls) => {
        const classStudents = state.students.filter((s) => s.active && s.className === cls);
        const sessions = ((state.sessions[month] && state.sessions[month][cls]) || []).sort((a, b) =>
          a.date.localeCompare(b.date)
        );

        const headerCols = sessions
          .map((sess) => {
            const shortDate = sess.date.slice(8, 10) + "/" + sess.date.slice(5, 7);
            const dt = new Date(sess.date + "T00:00:00");
            const dayTag = DAY_LABELS[dt.getDay()] || "";
            return `
              <th class="session-th">
                ${dayTag} (${shortDate})
                <button type="button" class="session-edit-btn" data-cls="${cls}" data-sess="${sess.id}" title="Đổi ngày buổi học">✎</button>
                <button class="session-del-btn" data-cls="${cls}" data-sess="${sess.id}" title="Xóa buổi này">✕</button>
                <button type="button" class="session-all-btn" data-cls="${cls}" data-sess="${sess.id}" title="Tick/Bỏ tick cả lớp">✓ Cả lớp</button>
              </th>
            `;
          })
          .join("");

        const rows = classStudents
          .map((stu, idx) => {
            let count = 0;
            const cells = sessions
              .map((sess) => {
                const checked = Array.isArray(sess.presentIds) && sess.presentIds.includes(stu.id);
                if (checked) count++;
                return `
                  <td class="att-cell">
                    <input type="checkbox" class="att-checkbox" data-cls="${cls}" data-sess="${sess.id}" data-sid="${stu.id}" ${checked ? "checked" : ""
                  } />
                  </td>
                `;
              })
              .join("");

            return `
              <tr>
                <td>${idx + 1}</td>
                <td class="sticky-col"><strong>${escapeHtml(stu.name)}</strong></td>
                ${cells}
                <td class="num"><strong>${count}</strong></td>
              </tr>
            `;
          })
          .join("");

        const schedLabel = getWeeklySchedule(cls).map((d) => DAY_LABELS[d]).join(", ");
        const isOpen = selectedClass !== "ALL" || expandedAttendanceClasses.has(cls);

        return `
          <div class="attendance-class-block ${isOpen ? "open" : ""}" data-cls="${cls}">
            <div class="attendance-class-header" data-toggle-cls="${cls}">
              <div>
                <div class="attendance-class-title">
                  <span class="att-chevron">▶</span>
                  <span>Lớp ${cls}</span>
                  <span class="badge badge-class">${classStudents.length} HS</span>
                </div>
                <div class="attendance-class-meta">${sessions.length} buổi${schedLabel ? ` • Lịch: ${schedLabel}` : ""}</div>
              </div>
              <div class="attendance-class-actions">
                <button type="button" class="btn btn-outline btn-sm btn-att-edit-sched" data-cls="${cls}" title="Điều chỉnh lịch học trong tuần của Lớp ${cls}">📅 Sửa lịch</button>
                <button type="button" class="btn btn-outline btn-sm btn-att-add-stu" data-cls="${cls}" title="Thêm học sinh mới vào Lớp ${cls}">+ Thêm HS</button>
              </div>
            </div>
            <div class="attendance-class-body">
              <div class="table-wrap" style="border:none;border-radius:0;">
                <table class="data-table att-table">
                  <thead>
                    <tr>
                      <th style="width:45px">STT</th>
                      <th class="sticky-col">Họ và tên</th>
                      ${headerCols}
                      <th class="num">Tổng buổi</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${sessions.length === 0
            ? `<tr><td colspan="3" style="text-align:center;color:#64748b;padding:16px;white-space:normal;">Chưa có buổi học nào trong tháng ${month} cho Lớp ${cls}. Bấm <strong>"📅 Tạo buổi theo lịch tháng"</strong> ở trên để tạo tự động.</td></tr>`
            : rows
          }
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    // Bind toggle open/collapse class block
    container.querySelectorAll("[data-toggle-cls]").forEach((hdr) => {
      hdr.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const cls = hdr.dataset.toggleCls;
        const block = hdr.closest(".attendance-class-block");
        if (block.classList.contains("open")) {
          expandedAttendanceClasses.delete(cls);
          block.classList.remove("open");
        } else {
          expandedAttendanceClasses.add(cls);
          block.classList.add("open");
        }
      });
    });

    // Bind quick + Thêm HS & 📅 Sửa lịch inside attendance class header
    container.querySelectorAll(".btn-att-add-stu").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const cls = btn.dataset.cls;
        expandedAttendanceClasses.add(cls);
        openStudentModal(null, cls);
      });
    });

    container.querySelectorAll(".btn-att-edit-sched").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const cls = btn.dataset.cls;
        expandedAttendanceClasses.add(cls);
        $("#schedClass").value = cls;
        $("#scheduleModalTitle").textContent = `📅 Điều chỉnh lịch học – Lớp ${cls}`;
        const curDays = getWeeklySchedule(cls);
        $$("#weekdayPicker input[type=checkbox]").forEach((cb) => {
          cb.checked = curDays.includes(parseInt(cb.value, 10));
        });
        $("#schedApplyMode").value = "remap";
        $("#scheduleModal").classList.add("open");
      });
    });

    container.querySelectorAll(".session-edit-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const { cls, sess } = btn.dataset;
        const list = (state.sessions[month] && state.sessions[month][cls]) || [];
        const sessionObj = list.find((x) => x.id === sess);
        if (!sessionObj) return;
        $("#editSessClass").value = cls;
        $("#editSessId").value = sess;
        $("#editSessNewDate").value = sessionObj.date;
        $("#editSessionDateTitle").textContent = `📅 Đổi ngày buổi học – Lớp ${cls}`;
        $("#editSessionDateModal").classList.add("open");
      });
    });

    // Bind checkboxes
    container.querySelectorAll(".att-checkbox").forEach((cb) => {
      cb.addEventListener("change", (e) => {
        const { cls, sess, sid } = e.target.dataset;
        const list = (state.sessions[month] && state.sessions[month][cls]) || [];
        const sessionObj = list.find((x) => x.id === sess);
        if (!sessionObj) return;
        if (!Array.isArray(sessionObj.presentIds)) sessionObj.presentIds = [];

        if (e.target.checked) {
          if (!sessionObj.presentIds.includes(sid)) sessionObj.presentIds.push(sid);
        } else {
          sessionObj.presentIds = sessionObj.presentIds.filter((x) => x !== sid);
        }

        // Clear manual override so tuition reflects attendance automatically
        if (state.tuition[month] && state.tuition[month][sid]) {
          delete state.tuition[month][sid].manualSessions;
        }
        saveState();
        renderSummary();
        renderTuitionTable();

        // Cập nhật trực tiếp số Tổng buổi trên dòng hiện tại, không vẽ lại bảng để giữ nguyên vị trí cuộn
        const row = e.target.closest("tr");
        if (row) {
          const totalCount = row.querySelectorAll(".att-checkbox:checked").length;
          const totalCell = row.querySelector("td.num strong");
          if (totalCell) totalCell.textContent = totalCount;
        }
      });
    });

    // Bind tick/untick all for a session
    container.querySelectorAll(".session-all-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const { cls, sess } = btn.dataset;
        const list = (state.sessions[month] && state.sessions[month][cls]) || [];
        const sessionObj = list.find((x) => x.id === sess);
        if (!sessionObj) return;
        const activeIds = state.students.filter((s) => s.active && s.className === cls).map((s) => s.id);
        const allChecked = activeIds.length > 0 && activeIds.every((id) => (sessionObj.presentIds || []).includes(id));
        sessionObj.presentIds = allChecked ? [] : activeIds;
        if (state.tuition[month]) {
          activeIds.forEach((sid) => {
            if (state.tuition[month][sid]) delete state.tuition[month][sid].manualSessions;
          });
        }
        saveState();
        renderSummary();
        renderTuitionTable();
        renderAttendance();
      });
    });

    // Bind delete session
    container.querySelectorAll(".session-del-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const { cls, sess } = btn.dataset;
        if (!confirm("Xóa buổi điểm danh này?")) return;
        if (!Array.isArray(state.config.deletedSessionIds)) state.config.deletedSessionIds = [];
        if (!state.config.deletedSessionIds.includes(sess)) state.config.deletedSessionIds.push(sess);
        state.sessions[month][cls] = state.sessions[month][cls].filter((x) => x.id !== sess);
        saveState();
        renderSummary();
        renderTuitionTable();
        renderAttendance();
      });
    });

    // Khôi phục vị trí cuộn ngang của từng lớp
    container.querySelectorAll(".attendance-class-block").forEach((block) => {
      const cls = block.dataset.cls;
      const wrap = block.querySelector(".table-wrap");
      if (cls && wrap && typeof savedScrollLeft[cls] === "number") {
        wrap.scrollLeft = savedScrollLeft[cls];
      }
    });
  }

  function deleteStudentById(sid) {
    const stu = state.students.find((x) => x.id === sid);
    if (!stu) return;
    if (!confirm(`Xóa học sinh "${stu.name}" (Lớp ${stu.className}) khỏi toàn bộ danh sách?`)) return;
    if (!Array.isArray(state.config.deletedStudentIds)) state.config.deletedStudentIds = [];
    const normId = String(sid).trim().toUpperCase();
    if (!state.config.deletedStudentIds.includes(sid)) state.config.deletedStudentIds.push(sid);
    if (normId && !state.config.deletedStudentIds.includes(normId)) state.config.deletedStudentIds.push(normId);
    state.students = state.students.filter((x) => x.id !== sid);
    for (const m of Object.keys(state.sessions || {})) {
      const mObj = state.sessions[m] || {};
      for (const cls of Object.keys(mObj)) {
        for (const sess of mObj[cls] || []) {
          if (Array.isArray(sess.presentIds)) {
            sess.presentIds = sess.presentIds.filter((id) => id !== sid);
          }
        }
      }
    }
    for (const m of Object.keys(state.tuition || {})) {
      if (state.tuition[m] && Object.prototype.hasOwnProperty.call(state.tuition[m], sid)) {
        delete state.tuition[m][sid];
      }
    }
    saveState();
    renderAll();
    showToast(`Đã xóa ${stu.name} khỏi danh sách!`, "success");
  }

  function renderStudentsTable() {
    const showInactive = $("#showInactiveStudents").checked;
    const search = ($("#studentSearch").value || "").trim().toLowerCase();
    const searchNoAccent = removeAccents(search);
    const students = getFilteredStudents(showInactive).filter((s) => {
      if (!search) return true;
      return (
        s.name.toLowerCase().includes(search) ||
        removeAccents(s.name).includes(searchNoAccent) ||
        String(s.id || "").toLowerCase().includes(search) ||
        (s.phone || "").toLowerCase().includes(search)
      );
    });

    const tbody = $("#studentsTableBody");
    tbody.innerHTML = students
      .map((s, idx) => {
        const rowClass = search ? "" : "compact-row";
        return `
          <tr class="${rowClass}">
            <td data-label="STT">${idx + 1}</td>
            <td data-label="Họ và tên"><div><strong>${escapeHtml(s.name)}</strong><span class="badge badge-class">${s.className}</span></div></td>
            <td data-label="Lớp"><span class="badge badge-class">Lớp ${s.className}</span></td>
            <td data-label="SĐT Phụ huynh">${escapeHtml(s.phone || "—")}</td>
            <td data-label="Đơn giá" class="num">${s.customRate === 0 ? "Miễn HP" : s.customRate ? formatVND(s.customRate) : "Theo lớp"}</td>
            <td data-label="Trạng thái">${s.active ? `<span class="badge badge-paid">Đang học</span>` : `<span class="badge badge-inactive">Đã nghỉ</span>`}</td>
            <td data-label="Ghi chú">${escapeHtml(s.note || "—")}</td>
            <td data-label="Thao tác">
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn btn-outline btn-sm btn-edit-stu" data-sid="${s.id}">Sửa</button>
                <button class="btn btn-outline btn-sm btn-del-stu" data-sid="${s.id}" style="color:var(--red);border-color:#fecaca;">🗑️ Xóa</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("tr.compact-row").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.closest("button, input")) return;
        tr.classList.toggle("compact-row");
      });
    });

    tbody.querySelectorAll(".btn-edit-stu").forEach((btn) => {
      btn.addEventListener("click", () => openStudentModal(btn.dataset.sid));
    });

    tbody.querySelectorAll(".btn-del-stu").forEach((btn) => {
      btn.addEventListener("click", () => deleteStudentById(btn.dataset.sid));
    });
  }

  function renderSettings() {
    for (const cls of ALL_CLASSES) {
      const el = $(`#rateClass${cls}`);
      if (el) el.value = state.config.rates[cls] ?? DEFAULT_APP_DATA.config.rates[cls] ?? 0;
    }
    $("#sheetsWebAppUrl").value = state.config.sheetsUrl || "";
    $("#autoSyncToggle").checked = Boolean(state.config.autoSync);
  }

  // Modals
  function openPaymentModal(studentId) {
    const month = getSelectedMonth();
    const stu = state.students.find((s) => s.id === studentId);
    if (!stu) return;
    const r = getTuitionRecord(month, stu);

    $("#payStudentId").value = stu.id;
    $("#payModalTitle").textContent = `Thu học phí: ${stu.name} (Lớp ${stu.className})`;
    $("#paySessions").value = r.sessions;
    $("#payAdjustment").value = r.adjustment;
    $("#payAmountPaid").value = r.amountPaid;
    $("#payMethod").value = r.method || "Chuyển khoản";
    $("#payDate").value = r.paidDate || getTodayISO();
    $("#payNote").value = r.note || "";

    const updateSummaryBox = () => {
      const sess = Math.max(0, parseInt($("#paySessions").value, 10) || 0);
      const adj = Number($("#payAdjustment").value || 0);
      const expected = Math.max(0, sess * r.rate + adj);
      $("#paySummaryBox").innerHTML = `
        Tháng <strong>${month}</strong> • Đơn giá: <strong>${formatVND(r.rate)}/buổi</strong><br>
        Tổng phải đóng: <strong style="color:var(--primary)">${formatVND(expected)}</strong>
      `;
      return expected;
    };

    updateSummaryBox();
    $("#paySessions").oninput = updateSummaryBox;
    $("#payAdjustment").oninput = updateSummaryBox;
    $("#btnFillFullAmount").onclick = () => {
      $("#payAmountPaid").value = updateSummaryBox();
    };

    $("#paymentModal").classList.add("open");
  }

  function openStudentModal(studentId = null, defaultClass = null) {
    if (studentId) {
      const stu = state.students.find((s) => s.id === studentId);
      if (!stu) return;
      $("#studentModalTitle").textContent = "Sửa thông tin học sinh";
      $("#stuId").value = stu.id;
      $("#stuName").value = stu.name;
      $("#stuClass").value = stu.className;
      $("#stuPhone").value = stu.phone || "";
      $("#stuCustomRate").value = stu.customRate || "";
      $("#stuActive").value = String(stu.active);
      $("#stuStartDate").value = stu.startDate || "";
      $("#stuNote").value = stu.note || "";
    } else {
      $("#studentModalTitle").textContent = "Thêm học sinh mới";
      $("#stuId").value = "";
      $("#stuName").value = "";
      $("#stuClass").value = defaultClass || (getSelectedClass() !== "ALL" ? getSelectedClass() : "6A");
      $("#stuPhone").value = "";
      $("#stuCustomRate").value = "";
      $("#stuActive").value = "true";
      $("#stuStartDate").value = getTodayISO();
      $("#stuNote").value = "";
    }
    $("#studentModal").classList.add("open");
  }

  function getReminderConfig() {
    const def = {
      enabled: false,
      scope: "ALL",
      classes: [],
      studentIds: [],
      month: "",
      deadlineText: "Hạn hoàn thành học phí: trước ngày 20 hàng tháng. Em nhắc phụ huynh hoàn thành giúp thầy nhé!"
    };
    return Object.assign(def, state.config.reminder || {});
  }

  function buildTuitionNoticesPayload() {
    const rem = getReminderConfig();
    const month = rem.month || getSelectedMonth();
    const items = {};
    if (rem.enabled) {
      const clsSet = new Set(rem.classes || []);
      const stuSet = new Set(rem.studentIds || []);
      for (const s of (state.students || [])) {
        if (!s || s.active === false) continue;
        if (rem.scope === "CLASSES" && !clsSet.has(s.className)) continue;
        if (rem.scope === "STUDENTS" && !stuSet.has(s.id)) continue;
        const r = getTuitionRecord(month, s);
        if (r.remaining <= 0) continue;
        items[s.id] = {
          id: s.id,
          name: s.name,
          nameNorm: removeAccents(s.name || ""),
          className: s.className,
          sessions: r.sessions,
          expected: r.expected,
          amountPaid: r.amountPaid,
          remaining: r.remaining,
          status: r.status
        };
      }
    }
    return {
      enabled: Boolean(rem.enabled),
      scope: rem.scope || "ALL",
      month,
      monthLabel: formatMonthVN(month),
      deadlineText: rem.deadlineText || "",
      updatedAt: new Date().toISOString(),
      items
    };
  }

  async function publishTuitionNotices(silent = true) {
    try {
      const noticePayload = buildTuitionNoticesPayload();
      const res = await fetch(FIREBASE_NOTICE_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(noticePayload)
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      if (!silent) {
        const count = Object.keys(noticePayload.items || {}).length;
        showToast(
          noticePayload.enabled
            ? `Đã bật nhắc học phí cho ${count} HS trên App!`
            : "Đã tắt nhắc học phí trên App HS!",
          "success"
        );
      }
      return true;
    } catch (err) {
      if (!silent) showToast("Lỗi gửi thông báo lên App HS: " + err.message, "error");
      return false;
    }
  }

  // Cloud Sync (Firebase chính + Google Sheets dự phòng)
  async function pushToGoogleSheets(silent = false) {
    const url = (state.config.sheetsUrl || "").trim();
    if (isPushing) {
      pushQueued = true;
      return;
    }

    isPushing = true;
    pushQueued = false;
    const dot = $("#syncStatusBadge .dot");
    dot.className = "dot syncing";
    $("#syncStatusText").textContent = "Đang đồng bộ...";

    try {
      // Trộn trước dữ liệu học phí mới nhất từ Cloud để không bao giờ ghi đè mất lượt đã thu từ máy khác/patch
      try {
        const curTuitionRes = await fetch(`${FIREBASE_BASE}/s/${FIREBASE_PREFIX}/tuition_app/tuition.json?_t=${Date.now()}`, { cache: "no-store" });
        if (curTuitionRes.ok) {
          const remoteTuition = await curTuitionRes.json();
          if (remoteTuition && typeof remoteTuition === "object") {
            const mergeRes = mergeTuitionMaps(state.tuition, remoteTuition);
            state.tuition = mergeRes.merged;
            purgeRemovedStudents(state);
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          }
        }
      } catch (_) { }

      const payload = getPayloadSnapshot();
      const payloadHash = computePayloadHash(payload);

      // 1. Đồng bộ lên Firebase (không giới hạn 50.000 ký tự/ô)
      const fbRes = await fetch(FIREBASE_APP_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ updatedAt: new Date().toISOString() }, payload))
      });
      if (!fbRes.ok) {
        throw new Error("Không kết nối được Cloud (HTTP " + fbRes.status + ")");
      }

      // Cập nhật thông báo học phí trên App HS nếu đang bật
      if (state.config.reminder) {
        publishTuitionNotices(true);
      }

      // 2. Đẩy thêm lên Google Sheets nếu có cấu hình (không chặn đồng bộ nếu Sheets báo lỗi 50k ký tự)
      if (url) {
        fetch(url, {
          method: "POST",
          credentials: "omit",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ action: "syncAll", payload })
        }).catch(() => { });
      }

      lastSyncedPayloadHash = payloadHash;
      if (!pushQueued) {
        setPendingSync(false);
        setSyncBadge("online", "Đã đồng bộ Cloud");
      }
      if (!silent) showToast("Đã đồng bộ dữ liệu lên Cloud (điện thoại & máy tính)!", "success");
    } catch (err) {
      setPendingSync(true);
      setSyncBadge("offline", "Lỗi đồng bộ Cloud");
      const msg = String(err && err.message ? err.message : err);
      const now = Date.now();
      if (!silent) {
        showToast("Không thể đồng bộ: " + msg, "error");
      } else if (now - lastErrorToastAt > 30000) {
        lastErrorToastAt = now;
        showToast("Đồng bộ Cloud lỗi: " + msg, "error");
      }
    } finally {
      isPushing = false;
      if (pushQueued) {
        pushQueued = false;
        pushToGoogleSheets(true);
      }
    }
  }

  async function syncStudentsFromClassManager() {
    try {
      const res = await fetch(`${FIREBASE_CLASSES_URL}?_t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return false;
      const classesObj = await res.json();
      if (!classesObj || typeof classesObj !== "object") return false;
      if (!Array.isArray(state.students) || !state.students.length) return false;

      const byId = new Map();
      state.students.forEach((stu) => {
        if (stu && stu.id) byId.set(String(stu.id).trim().toUpperCase(), stu);
      });

      const realClasses = new Set(["6A", "7A", "7B", "8A", "8B", "9A", "9B", "10", "11", "12"]);
      const ignoreCodes = new Set(["0000", "2222", "THAYTHO", "9033", "8004", "1012", "1222", "1224"]);
      if (Array.isArray(state.config.deletedStudentIds)) {
        state.config.deletedStudentIds.forEach((id) => {
          if (id) ignoreCodes.add(String(id).trim().toUpperCase());
        });
      }
      const chemClasses = new Set(["8B", "10", "11", "12"]);

      let changed = false;
      Object.values(classesObj).forEach((cl) => {
        if (!cl) return;
        const cName = String(cl.name || "").trim();
        const scList = Array.isArray(cl.sc) ? cl.sc : (cl.sc ? Object.values(cl.sc) : []);
        scList.forEach((st) => {
          if (!st || !st.c || !st.n) return;
          const codeU = String(st.c).trim().toUpperCase();
          const newName = String(st.n).replace(/\s+/g, " ").trim();
          if (!newName || /THỬ NGHIỆM/i.test(newName)) return;
          const hit = byId.get(codeU);
          if (!hit) {
            if (realClasses.has(cName) && !ignoreCodes.has(codeU)) {
              const newStu = {
                id: codeU,
                name: newName,
                className: cName,
                phone: "",
                note: chemClasses.has(cName) ? "Hóa" : "Toán",
                active: true
              };
              state.students.push(newStu);
              byId.set(codeU, newStu);
              changed = true;
            }
            return;
          }
          const localTs = Number(hit.nameUpdatedAt || 0);
          const remoteTs = Number(st.u || 0);
          if (hit.name !== newName && !(localTs && localTs > remoteTs)) {
            hit.name = newName;
            if (remoteTs) hit.nameUpdatedAt = remoteTs;
            changed = true;
          }
        });
      });

      if (changed) {
        saveState(true);
        lastSyncedPayloadHash = computePayloadHash(getPayloadSnapshot());
        renderAll();
      }
      return changed;
    } catch (e) {
      return false;
    }
  }

  async function pullFromGoogleSheets(silent = false, options = {}) {
    const url = (state.config.sheetsUrl || "").trim();
    if (isPulling || isPushing) return;
    if (silent && hasPendingSync()) {
      pushToGoogleSheets(true);
      return;
    }

    isPulling = true;
    const dot = $("#syncStatusBadge .dot");
    if (!silent || options.isInitial) {
      dot.className = "dot syncing";
      $("#syncStatusText").textContent = "Đang tải từ Cloud...";
    }

    try {
      let remotePayload = null;
      const fbRes = await fetch(`${FIREBASE_APP_URL}?_t=${Date.now()}`);
      if (fbRes.ok) {
        const fbData = await fbRes.json();
        if (fbData && (Array.isArray(fbData.students) || fbData.tuition)) {
          remotePayload = fbData;
        }
      }

      // Nếu Firebase chưa có dữ liệu, thử kéo từ Google Sheets lần đầu
      if (!remotePayload && url) {
        const sep = url.includes("?") ? "&" : "?";
        const res = await fetch(`${url}${sep}action=getAll&_t=${Date.now()}`, { credentials: "omit" });
        const text = await res.text();
        if (!text.trim().startsWith("<")) {
          const data = JSON.parse(text);
          if (data.status === "ok" && data.payload) {
            remotePayload = data.payload;
          }
        }
      }

      if (remotePayload) {
        const remoteHash = computePayloadHash(remotePayload);
        if (silent && lastSyncedPayloadHash && remoteHash === lastSyncedPayloadHash) {
          setSyncBadge("online", "Đã đồng bộ Cloud");
          syncStudentsFromClassManager();
          return;
        }

        if (remotePayload.config && remotePayload.config.rates) {
          state.config.rates = remotePayload.config.rates;
        }
        if (remotePayload.config && remotePayload.config.schedules) {
          state.config.schedules = remotePayload.config.schedules;
        }
        if (remotePayload.config && remotePayload.config.reminder) {
          state.config.reminder = remotePayload.config.reminder;
        }
        if (remotePayload.config && Array.isArray(remotePayload.config.deletedStudentIds)) {
          const mergedDeleted = new Set([
            ...(Array.isArray(state.config.deletedStudentIds) ? state.config.deletedStudentIds : []),
            ...remotePayload.config.deletedStudentIds
          ]);
          state.config.deletedStudentIds = Array.from(mergedDeleted);
        }
        if (remotePayload.config && Array.isArray(remotePayload.config.deletedSessionIds)) {
          const mergedDeletedSess = new Set([
            ...(Array.isArray(state.config.deletedSessionIds) ? state.config.deletedSessionIds : []),
            ...remotePayload.config.deletedSessionIds
          ]);
          state.config.deletedSessionIds = Array.from(mergedDeletedSess);
        }
        let needPushBack = false;
        if (Array.isArray(remotePayload.students) && remotePayload.students.length > 0) {
          const localById = new Map((state.students || []).map((s) => [String(s.id), s]));
          const remoteById = new Map(remotePayload.students.map((s) => [String(s.id), s]));
          const mergedStudents = remotePayload.students.map((rStu) => {
            const lStu = localById.get(String(rStu.id));
            if (!lStu) return rStu;
            const lTs = Number(lStu.updatedAt || lStu.nameUpdatedAt || 0);
            const rTs = Number(rStu.updatedAt || rStu.nameUpdatedAt || 0);
            if (lTs > rTs) {
              needPushBack = true;
              return lStu;
            }
            return rStu;
          });
          // Giữ lại học sinh mới thêm ở máy này nếu chưa kịp lên Cloud
          const deletedSet = new Set(Array.isArray(state.config.deletedStudentIds) ? state.config.deletedStudentIds : []);
          for (const lStu of state.students || []) {
            const sid = String(lStu.id);
            if (!remoteById.has(sid) && !deletedSet.has(sid) && Number(lStu.updatedAt || lStu.nameUpdatedAt || 0) > 0) {
              mergedStudents.push(lStu);
              needPushBack = true;
            }
          }
          state.students = mergedStudents;
        }
        if (remotePayload.sessions) state.sessions = remotePayload.sessions;
        if (remotePayload.tuition) {
          const mergeRes = mergeTuitionMaps(state.tuition, remotePayload.tuition);
          state.tuition = mergeRes.merged;
          if (mergeRes.localWonAny) needPushBack = true;
        }

        const purgedRemote = purgeRemovedStudents(state);
        const prunedMonthsRemote = [];
        for (const m of Object.keys(state.sessions || {})) {
          if (pruneEmptyOffScheduleSessions(m) > 0) {
            prunedMonthsRemote.push(m);
            needPushBack = true;
          }
        }
        for (const m of prunedMonthsRemote) {
          generateSessionsForMonth(m, false);
        }
        generateSessionsForMonth(getCurrentMonth(), true);
        saveState(false);
        lastSyncedPayloadHash = computePayloadHash(getPayloadSnapshot());

        renderAll();
        if (purgedRemote || needPushBack) {
          setSyncBadge("online", "Đang đồng bộ bù...");
          isPulling = false;
          pushToGoogleSheets(true);
        } else {
          setSyncBadge("online", "Đã đồng bộ Cloud");
        }
        if (!silent) {
          showToast("Đã tải dữ liệu mới nhất từ Cloud!", "success");
        }
        syncStudentsFromClassManager();
      } else {
        dot.className = "dot online";
        $("#syncStatusText").textContent = "Đã kết nối Cloud";
        if (state.config.autoSync && state.students && state.students.length > 0) {
          isPulling = false;
          pushToGoogleSheets(true);
          return;
        }
        if (!silent) showToast("Cloud chưa có dữ liệu, hãy bấm Đồng bộ lên Cloud.", "error");
        syncStudentsFromClassManager();
      }
    } catch (err) {
      dot.className = "dot offline";
      $("#syncStatusText").textContent = "Lỗi tải từ Cloud";
      if (!silent) showToast("Lỗi tải dữ liệu: " + err.message, "error");
    } finally {
      isPulling = false;
    }
  }

  // Export CSV
  function exportTuitionCSV() {
    const month = getSelectedMonth();
    const students = getFilteredStudents(false);
    const headers = [
      "STT",
      "Ho va ten",
      "Lop",
      "So buoi",
      "Don gia",
      "Dieu chinh",
      "Phai dong",
      "Da dong",
      "Con no",
      "Trang thai",
      "Hinh thuc",
      "Ngay dong",
      "Ghi chu"
    ];

    const rows = students.map((s, idx) => {
      const r = getTuitionRecord(month, s);
      const stLabel = r.status === "PAID" ? "Da dong" : r.status === "PARTIAL" ? "Con no" : "Chua dong";
      return [
        idx + 1,
        s.name,
        `Lop ${s.className}`,
        r.sessions,
        r.rate,
        r.adjustment,
        r.expected,
        r.amountPaid,
        r.remaining,
        stLabel,
        r.method,
        r.paidDate,
        r.note
      ];
    });

    const csvContent =
      "\uFEFF" +
      [headers, ...rows]
        .map((row) => row.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(","))
        .join("\r\n");

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `HOC_PHI_THANG_${month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Đã xuất file HOC_PHI_THANG_${month}.csv`, "success");
  }

  function removeAccents(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Event listeners setup
  function init() {
    const [curY, curM] = getCurrentMonth().split("-");
    $("#yearSelect").value = curY;
    $("#monthSelect").value = curM;
    $("#newSessionDate").value = getTodayISO();

    // Tabs
    $$(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        $$(".tab").forEach((t) => t.classList.remove("active"));
        $$(".tab-panel").forEach((p) => p.classList.remove("active"));
        tab.classList.add("active");
        $(`#panel-${tab.dataset.tab}`).classList.add("active");
      });
    });

    // Global filters
    const onMonthYearChange = () => {
      const m = getSelectedMonth();
      const pruned = pruneEmptyOffScheduleSessions(m);
      const added = generateSessionsForMonth(m, true);
      if (pruned > 0 || added > 0) saveState(false);
      renderAll();
    };
    $("#monthSelect").addEventListener("change", onMonthYearChange);
    $("#yearSelect").addEventListener("change", onMonthYearChange);
    $("#classFilter").addEventListener("change", renderAll);

    // Tuition filters
    $("#tuitionSearch").addEventListener("input", renderTuitionTable);
    $("#tuitionStatusFilter").addEventListener("change", renderTuitionTable);
    $("#btnAddStudentTuition").addEventListener("click", () => openStudentModal());
    $("#btnExportCSV").addEventListener("click", exportTuitionCSV);
    $("#btnRecalcFromAttendance").addEventListener("click", () => {
      const month = getSelectedMonth();
      if (state.tuition[month]) {
        const nowIso = new Date().toISOString();
        for (const sid of Object.keys(state.tuition[month])) {
          delete state.tuition[month][sid].manualSessions;
          state.tuition[month][sid].updatedAt = nowIso;
        }
      }
      saveState();
      renderSummary();
      renderTuitionTable();
      showToast("Đã cập nhật số buổi từ bảng điểm danh!", "success");
    });

    // Attendance generate month schedule button
    $("#btnGenerateMonthSessions").addEventListener("click", () => {
      const month = getSelectedMonth();
      const pruned = pruneEmptyOffScheduleSessions(month);
      const added = generateSessionsForMonth(month, false);
      saveState();
      renderAll();
      showToast(
        added > 0 || pruned > 0
          ? `Đã cập nhật lịch tháng ${formatMonthVN(month)} (thêm ${added}, dọn ${pruned} buổi dư)!`
          : `Tháng ${formatMonthVN(month)} đã khớp đúng lịch rồi!`,
        "success"
      );
    });

    // Attendance add session
    $("#btnAddSession").addEventListener("click", () => {
      const month = getSelectedMonth();
      const date = $("#newSessionDate").value;
      const cls = $("#newSessionClass").value;
      if (!date) {
        showToast("Vui lòng chọn ngày học!", "error");
        return;
      }
      if (!state.sessions[month]) state.sessions[month] = {};
      if (!state.sessions[month][cls]) state.sessions[month][cls] = [];

      const exists = state.sessions[month][cls].some((s) => s.date === date);
      if (exists) {
        showToast(`Lớp ${cls} đã có buổi ngày ${date}!`, "error");
        return;
      }

      const activeIds = state.students.filter((s) => s.active && s.className === cls).map((s) => s.id);
      state.sessions[month][cls].push({
        id: "S_" + Date.now(),
        date,
        presentIds: activeIds // Mặc định tick tất cả có mặt để thầy chỉ cần bỏ tick HS vắng
      });

      saveState();
      renderSummary();
      renderTuitionTable();
      renderAttendance();
      showToast(`Đã thêm buổi ${date} cho Lớp ${cls} (mặc định có mặt tất cả)`, "success");
    });

    // Students
    $("#studentSearch").addEventListener("input", renderStudentsTable);
    $("#showInactiveStudents").addEventListener("change", renderStudentsTable);
    $("#btnAddStudent").addEventListener("click", () => openStudentModal(null));
    $("#btnBulkImport").addEventListener("click", () => {
      $("#bulkText").value = "";
      $("#bulkImportModal").classList.add("open");
    });

    $("#bulkImportForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const defaultCls = $("#bulkDefaultClass").value;
      const lines = ($("#bulkText").value || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      if (lines.length === 0) {
        showToast("Chưa có dòng nào để nhập!", "error");
        return;
      }

      let added = 0;
      let skipped = 0;
      const now = Date.now();

      lines.forEach((line, idx) => {
        // Hỗ trợ copy từ Excel (tab), dấu phẩy, hoặc "Tên - Lớp 10"
        let parts = line.split(/\t|,|;/).map((p) => p.trim()).filter(Boolean);
        let name = parts[0] || "";
        let cls = defaultCls;
        let phone = "";

        // Bỏ số thứ tự đầu dòng nếu có (VD: "1. Nguyễn Văn A" hoặc "1\tNguyễn Văn A")
        if (/^\d+$/.test(name) && parts.length >= 2) {
          parts.shift();
          name = parts[0] || "";
        }
        name = name.replace(/^\d+[\.\)\-\s]+/, "").trim();

        // Tìm lớp trong các cột hoặc cuối tên
        const joined = line.toLowerCase();
        const clsMatch = joined.match(/\b(6a|7a|7b|8a|8b|9a|9b|10|11|12)\b/i);
        if (parts[1]) {
          const p1m = parts[1].match(/\b(6a|7a|7b|8a|8b|9a|9b|10|11|12)\b/i);
          if (p1m) cls = p1m[1].toUpperCase();
        } else if (clsMatch) {
          cls = clsMatch[1].toUpperCase();
          name = name.replace(/[-–]?\s*(lớp|lop)?\s*(6a|7a|7b|8a|8b|9a|9b|10|11|12)\s*$/i, "").trim();
        }

        // Tìm SĐT nếu có
        for (const p of parts.slice(1)) {
          const ph = p.replace(/\s+/g, "");
          if (/^0\d{8,10}$/.test(ph)) {
            phone = ph;
            break;
          }
        }

        if (!name) return;

        const exists = state.students.some(
          (s) => s.className === cls && s.name.toLowerCase() === name.toLowerCase()
        );
        if (exists) {
          skipped++;
          return;
        }

        state.students.push({
          id: `HS${cls}_${now}_${idx}`,
          name,
          className: cls,
          phone,
          customRate: null,
          active: true,
          note: ""
        });
        added++;
      });

      $("#bulkImportModal").classList.remove("open");
      if (added > 0) {
        saveState();
        // Tự động dọn các buổi trống không thuộc lịch và tạo sẵn lịch buổi học cho tháng hiện tại
        let changedInit = false;
        for (const m of Object.keys(state.sessions || {})) {
          if (pruneEmptyOffScheduleSessions(m) > 0) changedInit = true;
        }
        if (generateSessionsForMonth(getCurrentMonth(), true) > 0) changedInit = true;
        if (changedInit) saveState(false);

        renderAll();
      }
      showToast(`Đã thêm ${added} học sinh${skipped ? ` (bỏ qua ${skipped} tên trùng)` : ""}!`, "success");
    });

    $("#studentForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const id = $("#stuId").value;
      const name = $("#stuName").value.trim();
      const className = $("#stuClass").value;
      const phone = $("#stuPhone").value.trim();
      const customRateRaw = $("#stuCustomRate").value.trim();
      const customRate = customRateRaw === "" ? null : Number(customRateRaw);
      const active = $("#stuActive").value === "true";
      const startDate = $("#stuStartDate").value || "";
      let note = $("#stuNote").value.trim();

      if (!id && startDate && !note) {
        const dParts = startDate.split("-");
        if (dParts.length === 3) {
          note = `Vào học từ ${dParts[2]}/${dParts[1]}/${dParts[0]}`;
        }
      }

      if (id) {
        const idx = state.students.findIndex((s) => s.id === id);
        if (idx !== -1) {
          const nowTs = Date.now();
          state.students[idx] = {
            ...state.students[idx],
            name,
            className,
            phone,
            customRate,
            active,
            startDate,
            note,
            nameUpdatedAt: nowTs,
            updatedAt: nowTs
          };
        }
        showToast("Đã cập nhật thông tin học sinh!", "success");
      } else {
        const nowTs = Date.now();
        const newId = `HS${className}_${nowTs}`;
        state.students.push({
          id: newId,
          name,
          className,
          phone,
          customRate,
          active,
          startDate,
          note,
          nameUpdatedAt: nowTs,
          updatedAt: nowTs
        });
        // Nếu lớp đã có buổi học đúng ngày bắt đầu học, tự động tick có mặt buổi đó luôn
        if (startDate) {
          const mKey = startDate.slice(0, 7);
          const classSess = (state.sessions[mKey] && state.sessions[mKey][className]) || [];
          const matchSess = classSess.find((s) => s.date === startDate);
          if (matchSess) {
            if (!Array.isArray(matchSess.presentIds)) matchSess.presentIds = [];
            if (!matchSess.presentIds.includes(newId)) matchSess.presentIds.push(newId);
          }
        }
        showToast("Đã thêm học sinh mới!", "success");
      }

      $("#studentModal").classList.remove("open");
      saveState();
      // Tự động dọn các buổi trống không thuộc lịch và tạo sẵn lịch buổi học cho tháng hiện tại
      let changedInit = false;
      for (const m of Object.keys(state.sessions || {})) {
        if (pruneEmptyOffScheduleSessions(m) > 0) changedInit = true;
      }
      if (generateSessionsForMonth(getCurrentMonth(), true) > 0) changedInit = true;
      if (changedInit) saveState(false);

      renderAll();
    });

    // Payment modal submit
    $("#paymentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const month = getSelectedMonth();
      const sid = $("#payStudentId").value;
      const stu = state.students.find((x) => x.id === sid);
      const rec = ensureTuitionRecord(month, sid);
      const prevPaid = Number(rec.amountPaid || 0);
      const newPaid = Math.max(0, Number($("#payAmountPaid").value || 0));
      rec.manualSessions = Math.max(0, parseInt($("#paySessions").value, 10) || 0);
      rec.adjustment = Number($("#payAdjustment").value || 0);
      rec.amountPaid = newPaid;
      if (newPaid === 0 && prevPaid > 0) {
        rec.clearedPaid = true;
      } else if (newPaid > 0) {
        delete rec.clearedPaid;
      }
      rec.method = $("#payMethod").value;
      rec.paidDate = $("#payDate").value;
      rec.note = $("#payNote").value.trim();
      rec.updatedAt = new Date().toISOString();

      $("#paymentModal").classList.remove("open");
      saveState();
      patchTuitionRecordToCloud(month, sid, rec);
      renderSummary();
      renderTuitionTable();
      if (stu && rec.amountPaid > 0) {
        const msg = buildThankYouMessage(stu, month, rec.amountPaid);
        const copied = await copyTextToClipboard(msg);
        showToast(
          copied ? "Đã lưu & copy sẵn tin nhắn cảm ơn gửi phụ huynh!" : "Đã lưu thông tin học phí!",
          "success"
        );
      } else {
        showToast("Đã lưu thông tin học phí!", "success");
      }
    });

    // Edit session date modal submit
    $("#editSessionDateForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const month = getSelectedMonth();
      const cls = $("#editSessClass").value;
      const sessId = $("#editSessId").value;
      const newDate = $("#editSessNewDate").value;
      if (!newDate) return;

      const list = (state.sessions[month] && state.sessions[month][cls]) || [];
      const sessionObj = list.find((x) => x.id === sessId);
      if (!sessionObj) return;

      const dup = list.some((x) => x.id !== sessId && x.date === newDate);
      if (dup) {
        showToast(`Lớp ${cls} đã có buổi học ngày ${newDate} rồi!`, "error");
        return;
      }

      const targetMonth = newDate.slice(0, 7);
      if (targetMonth !== month) {
        state.sessions[month][cls] = list.filter((x) => x.id !== sessId);
        if (!state.sessions[targetMonth]) state.sessions[targetMonth] = {};
        if (!state.sessions[targetMonth][cls]) state.sessions[targetMonth][cls] = [];
        sessionObj.date = newDate;
        state.sessions[targetMonth][cls].push(sessionObj);
      } else {
        sessionObj.date = newDate;
      }

      $("#editSessionDateModal").classList.remove("open");
      saveState();
      renderSummary();
      renderTuitionTable();
      renderAttendance();
      showToast(`Đã đổi ngày buổi học sang ${newDate}!`, "success");
    });

    // Edit class weekly schedule modal submit
    $("#scheduleForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const cls = $("#schedClass").value;
      const days = $$("#weekdayPicker input[type=checkbox]:checked").map((cb) => parseInt(cb.value, 10));
      if (!state.config.schedules) state.config.schedules = {};
      state.config.schedules[cls] = days;

      const mode = $("#schedApplyMode").value;
      if (mode !== "futureOnly") {
        const month = getSelectedMonth();
        if (!state.sessions[month]) state.sessions[month] = {};
        const existing = (state.sessions[month][cls] || []).slice().sort((a, b) => a.date.localeCompare(b.date));

        const [yStr, mStr] = month.split("-");
        const year = parseInt(yStr, 10);
        const monthIdx = parseInt(mStr, 10) - 1;
        const newDates = [];
        const d = new Date(year, monthIdx, 1);
        while (d.getMonth() === monthIdx) {
          if (days.includes(d.getDay())) {
            newDates.push(`${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
          }
          d.setDate(d.getDate() + 1);
        }

        if (mode === "remap") {
          const byDate = new Map(existing.map((s) => [s.date, s]));
          const unmatchedChecked = existing.filter(
            (s) => !newDates.includes(s.date) && Array.isArray(s.presentIds) && s.presentIds.length > 0
          );
          const hasAnyMatchedChecked = newDates.some((iso) => {
            const s = byDate.get(iso);
            return s && Array.isArray(s.presentIds) && s.presentIds.length > 0;
          });

          let fallbackIdx = 0;
          state.sessions[month][cls] = newDates.map((iso) => {
            const exact = byDate.get(iso);
            if (exact) {
              return {
                id: `S_${cls}_${iso}`,
                date: iso,
                presentIds: Array.isArray(exact.presentIds) ? exact.presentIds : []
              };
            }
            // Nếu chưa có buổi nào khớp ngày được tick, chuyển điểm danh theo thứ tự từ lịch cũ sang
            const fb = !hasAnyMatchedChecked ? unmatchedChecked[fallbackIdx++] : null;
            return {
              id: `S_${cls}_${iso}`,
              date: iso,
              presentIds: fb && Array.isArray(fb.presentIds) ? fb.presentIds : []
            };
          });
        } else {
          // emptyOnly: giữ các buổi đã tick, tạo mới các buổi trống theo lịch mới
          const kept = existing.filter((s) => Array.isArray(s.presentIds) && s.presentIds.length > 0);
          for (const iso of newDates) {
            if (!kept.some((s) => s.date === iso)) {
              kept.push({ id: `S_${cls}_${iso}`, date: iso, presentIds: [] });
            }
          }
          state.sessions[month][cls] = kept;
        }
      }

      $("#scheduleModal").classList.remove("open");
      saveState();
      renderSummary();
      renderTuitionTable();
      renderAttendance();
      showToast(`Đã cập nhật lịch học cho Lớp ${cls}!`, "success");
    });

    // Close modals
    $$("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(`#${btn.dataset.close}`).classList.remove("open");
      });
    });

    // Settings
    $("#btnSaveRates").addEventListener("click", () => {
      for (const cls of ALL_CLASSES) {
        const el = $(`#rateClass${cls}`);
        if (el) state.config.rates[cls] = Math.max(0, Number(el.value || 0));
      }
      saveState();
      // Tự động dọn các buổi trống không thuộc lịch và tạo sẵn lịch buổi học cho tháng hiện tại
      let changedInit = false;
      for (const m of Object.keys(state.sessions || {})) {
        if (pruneEmptyOffScheduleSessions(m) > 0) changedInit = true;
      }
      if (generateSessionsForMonth(getCurrentMonth(), true) > 0) changedInit = true;
      if (changedInit) saveState(false);

      renderAll();
      showToast("Đã lưu đơn giá học phí!", "success");
    });

    $("#btnSaveSheetsConfig").addEventListener("click", () => {
      state.config.sheetsUrl = $("#sheetsWebAppUrl").value.trim();
      state.config.autoSync = $("#autoSyncToggle").checked;
      saveState(false);
      updateSyncBadge();
      if (state.config.sheetsUrl) {
        pushToGoogleSheets(false);
      } else {
        showToast("Đã lưu cài đặt!", "success");
      }
    });

    $("#btnResetDefaultData").addEventListener("click", () => {
      if (!confirm("Khôi phục danh sách 49 học sinh mặc định? Dữ liệu điểm danh/học phí hiện tại sẽ bị xóa.")) return;
      state = structuredClone(DEFAULT_APP_DATA);
      saveState(false);
      // Tự động dọn các buổi trống không thuộc lịch và tạo sẵn lịch buổi học cho tháng hiện tại
      let changedInit = false;
      for (const m of Object.keys(state.sessions || {})) {
        if (pruneEmptyOffScheduleSessions(m) > 0) changedInit = true;
      }
      if (generateSessionsForMonth(getCurrentMonth(), true) > 0) changedInit = true;
      if (changedInit) saveState(false);

      renderAll();
      showToast("Đã khôi phục dữ liệu mặc định!", "success");
    });

    // Topbar sync buttons
    $("#btnPushSheets").addEventListener("click", () => pushToGoogleSheets(false));

    // Nhắc nộp học phí trên App học sinh
    let remSelectedStuIds = new Set();
    let remSelectedClasses = new Set();

    function renderReminderClasses() {
      const list = $("#remClassesList");
      if (!list) return;
      list.innerHTML = ALL_CLASSES.map((cls) => {
        const checked = remSelectedClasses.has(cls) ? "checked" : "";
        return `<label style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid #cbd5e1;border-radius:8px;cursor:pointer;background:#f8fafc;font-weight:600;font-size:13px;">
          <input type="checkbox" class="rem-cls-chk" value="${cls}" ${checked} /> Lớp ${cls}
        </label>`;
      }).join("");
      list.querySelectorAll(".rem-cls-chk").forEach((chk) => {
        chk.addEventListener("change", () => {
          if (chk.checked) remSelectedClasses.add(chk.value);
          else remSelectedClasses.delete(chk.value);
        });
      });
    }

    function renderReminderStudents() {
      const list = $("#remStudentsList");
      if (!list) return;
      const month = getSelectedMonth();
      const q = removeAccents(($("#remStuSearch").value || "").trim().toLowerCase());
      const rows = (state.students || [])
        .filter((s) => s && s.active !== false)
        .map((s) => ({ s, r: getTuitionRecord(month, s) }))
        .filter(({ s }) => {
          if (!q) return true;
          return removeAccents(`${s.id || ""} ${s.name} ${s.className}`).includes(q);
        })
        .sort((a, b) => (b.r.remaining - a.r.remaining) || a.s.className.localeCompare(b.s.className));

      list.innerHTML = rows.map(({ s, r }) => {
        const checked = remSelectedStuIds.has(s.id) ? "checked" : "";
        const badge = r.remaining > 0
          ? `<span style="color:#dc2626;font-weight:700;font-size:12px;">Còn nợ ${formatVND(r.remaining)}</span>`
          : `<span style="color:#16a34a;font-size:12px;">Đã đóng đủ</span>`;
        return `<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:${r.remaining > 0 ? "#fff7ed" : "#f8fafc"};cursor:pointer;">
          <span style="display:flex;align-items:center;gap:8px;">
            <input type="checkbox" class="rem-stu-chk" value="${s.id}" ${checked} />
            <strong>${escapeHtml(s.name)}</strong>
            <span class="badge badge-class">Lớp ${s.className}</span>
          </span>
          ${badge}
        </label>`;
      }).join("") || `<div style="color:#64748b;text-align:center;padding:12px;">Không tìm thấy học sinh.</div>`;

      list.querySelectorAll(".rem-stu-chk").forEach((chk) => {
        chk.addEventListener("change", () => {
          if (chk.checked) remSelectedStuIds.add(chk.value);
          else remSelectedStuIds.delete(chk.value);
          $("#remStuSelectedCount").textContent = String(remSelectedStuIds.size);
        });
      });
      $("#remStuSelectedCount").textContent = String(remSelectedStuIds.size);
    }

    function syncReminderScopeVisibility() {
      const scope = $("#remScope").value;
      $("#remClassesGroup").style.display = scope === "CLASSES" ? "" : "none";
      $("#remStudentsGroup").style.display = scope === "STUDENTS" ? "" : "none";
    }

    if ($("#btnTuitionReminder")) {
      $("#btnTuitionReminder").addEventListener("click", () => {
        const rem = getReminderConfig();
        const month = getSelectedMonth();
        $("#remMonthLabel").textContent = formatMonthVN(month);
        $("#remEnabled").checked = Boolean(rem.enabled);
        $("#remScope").value = rem.scope || "ALL";
        $("#remDeadlineText").value = rem.deadlineText || "";
        remSelectedClasses = new Set(rem.classes || []);
        remSelectedStuIds = new Set(rem.studentIds || []);
        renderReminderClasses();
        renderReminderStudents();
        syncReminderScopeVisibility();
        $("#reminderModal").classList.add("open");
      });

      $("#remScope").addEventListener("change", syncReminderScopeVisibility);
      $("#remStuSearch").addEventListener("input", renderReminderStudents);
      $("#remSelectUnpaidBtn").addEventListener("click", () => {
        const month = getSelectedMonth();
        (state.students || []).forEach((s) => {
          if (s && s.active !== false && getTuitionRecord(month, s).remaining > 0) {
            remSelectedStuIds.add(s.id);
          }
        });
        renderReminderStudents();
      });
      $("#remClearStuBtn").addEventListener("click", () => {
        remSelectedStuIds.clear();
        renderReminderStudents();
      });

      $("#reminderForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        state.config.reminder = {
          enabled: $("#remEnabled").checked,
          scope: $("#remScope").value,
          classes: Array.from(remSelectedClasses),
          studentIds: Array.from(remSelectedStuIds),
          month: getSelectedMonth(),
          deadlineText: $("#remDeadlineText").value.trim()
        };
        saveState();
        await publishTuitionNotices(false);
        $("#reminderModal").classList.remove("open");
      });
    }

    // Tự động dọn các buổi trống không thuộc lịch và tạo sẵn lịch buổi học cho tháng hiện tại
    let changedInit = false;
    const prunedMonthsInit = [];
    for (const m of Object.keys(state.sessions || {})) {
      if (pruneEmptyOffScheduleSessions(m) > 0) {
        changedInit = true;
        prunedMonthsInit.push(m);
      }
    }
    for (const m of prunedMonthsInit) {
      generateSessionsForMonth(m, false);
    }
    if (generateSessionsForMonth(getCurrentMonth(), true) > 0) changedInit = true;
    if (changedInit) saveState(false);

    renderAll();
    if (hasPendingSync()) {
      pushToGoogleSheets(true);
    } else {
      pullFromGoogleSheets(true, { isInitial: true });
    }

    window.addEventListener("pagehide", () => {
      if (syncDebounceTimer) {
        clearTimeout(syncDebounceTimer);
        syncDebounceTimer = null;
        if (hasPendingSync()) pushToGoogleSheets(true);
      }
    });

    // Tự động đồng bộ 2 chiều khi chuyển tab/mở lại app trên điện thoại hoặc máy tính
    const syncOnResume = () => {
      if (document.visibilityState !== "visible") return;
      if (!state.config.autoSync) return;
      if (hasPendingSync()) {
        pushToGoogleSheets(true);
      } else if (!document.querySelector(".modal-backdrop.open")) {
        pullFromGoogleSheets(true);
      }
    };
    document.addEventListener("visibilitychange", syncOnResume);
    window.addEventListener("focus", syncOnResume);
    window.addEventListener("online", () => {
      if (state.config.autoSync) {
        if (hasPendingSync()) pushToGoogleSheets(true);
        else pullFromGoogleSheets(true);
      }
    });

    window.addEventListener("message", (e) => {
      if (e && e.data && e.data.type === "syncRosterFromClassManager") {
        syncStudentsFromClassManager();
      }
    });

    // Tự động kiểm tra dữ liệu mới mỗi 15 giây khi đang mở trang
    setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (navigator.onLine === false) return;
      if (!state.config.autoSync) return;
      if (isPushing || isPulling) return;
      if (hasPendingSync()) {
        pushToGoogleSheets(true);
      } else if (!document.querySelector(".modal-backdrop.open")) {
        pullFromGoogleSheets(true);
      }
    }, 15000);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
