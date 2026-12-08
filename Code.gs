/**
 * Google Apps Script - Backend Quản Lý Học Phí (Thầy Nguyễn Lương Thọ)
 *
 * HƯỚNG DẪN CÀI ĐẶT:
 * 1. Mở Google Sheets -> Tiện ích mở rộng (Extensions) -> Apps Script
 * 2. Dán toàn bộ code này vào file Code.gs và Lưu (Ctrl+S)
 * 3. Bấm Triển khai (Deploy) -> Tùy chọn triển khai mới (New deployment)
 * 4. Chọn loại: Ứng dụng web (Web app)
 *    - Thực thi với tư cách: Tôi (Me)
 *    - Ai có quyền truy cập: Bất kỳ ai (Anyone)
 * 5. Bấm Triển khai, cấp quyền, rồi copy URL dán vào tab "Cài Đặt & Google Sheets" trong app.
 */

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || "getAll";
    if (action === "getAll") {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var rawSheet = ss.getSheetByName("_DATA_JSON");
      if (!rawSheet) {
        return jsonResponse({ status: "ok", payload: null, updatedAt: null });
      }
      var lastRow = rawSheet.getLastRow();
      if (lastRow < 1) {
        return jsonResponse({ status: "ok", payload: null, updatedAt: null });
      }
      var values = rawSheet.getRange(1, 1, lastRow, 1).getValues();
      var chunks = [];
      for (var i = 0; i < values.length; i++) {
        if (values[i][0]) chunks.push(String(values[i][0]));
      }
      var jsonStr = chunks.join("");
      if (!jsonStr) {
        return jsonResponse({ status: "ok", payload: null, updatedAt: null });
      }
      var updatedAt = rawSheet.getRange("B1").getValue() || null;
      return jsonResponse({
        status: "ok",
        updatedAt: updatedAt ? String(updatedAt) : null,
        payload: JSON.parse(jsonStr)
      });
    }
    return jsonResponse({ status: "error", message: "Unknown action" });
  } catch (err) {
    return jsonResponse({ status: "error", message: err.toString() });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var body = JSON.parse(e.postData.contents);
    if (body.action === "syncAll" && body.payload) {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var payload = body.payload;
      var updatedAt = new Date().toISOString();

      // 1. Lưu bản sao JSON đầy đủ (chia nhỏ <= 40.000 ký tự/ô để không vượt giới hạn 50.000 ký tự của Google Sheets)
      var rawSheet = getOrCreateSheet(ss, "_DATA_JSON");
      var jsonStr = JSON.stringify(payload);
      var CHUNK_SIZE = 40000;
      var chunkRows = [];
      for (var i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
        chunkRows.push([jsonStr.slice(i, i + CHUNK_SIZE)]);
      }
      rawSheet.clear();
      if (chunkRows.length > 0) {
        rawSheet.getRange(1, 1, chunkRows.length, 1).setValues(chunkRows);
      }
      rawSheet.getRange("B1").setValue(updatedAt);
      rawSheet.hideSheet();

      // 2. Ghi sheet Danh sách học sinh (dễ xem trên điện thoại)
      writeStudentsSheet(ss, payload.students || [], (payload.config && payload.config.rates) || {});

      // 3. Ghi sheet Học phí theo từng tháng (dễ xem trên điện thoại)
      writeTuitionSheet(ss, payload);

      return jsonResponse({ status: "ok", updatedAt: updatedAt });
    }
    return jsonResponse({ status: "error", message: "Invalid payload" });
  } catch (err) {
    return jsonResponse({ status: "error", message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function writeStudentsSheet(ss, students, rates) {
  var sheet = getOrCreateSheet(ss, "Danh_Sach_HS");
  sheet.clear();
  var headers = ["STT", "Mã HS", "Họ và tên", "Lớp", "SĐT Phụ huynh", "Đơn giá/buổi", "Trạng thái", "Ghi chú"];
  var rows = [headers];

  for (var i = 0; i < students.length; i++) {
    var s = students[i];
    var rate = s.customRate ? Number(s.customRate) : Number(rates[s.className] || 0);
    rows.push([
      i + 1,
      s.id,
      s.name,
      "Lớp " + s.className,
      s.phone || "",
      rate,
      s.active ? "Đang học" : "Đã nghỉ",
      s.note || ""
    ]);
  }

  sheet.getRange(1, 1, rows.length, headers.length).setValues(rows);
  styleHeader(sheet, headers.length);
  if (rows.length > 1) {
    sheet.getRange(2, 6, rows.length - 1, 1).setNumberFormat("#,##0");
  }
  sheet.autoResizeColumns(1, headers.length);
}

function writeTuitionSheet(ss, payload) {
  var sheet = getOrCreateSheet(ss, "Hoc_Phi_Theo_Thang");
  sheet.clear();
  var headers = [
    "Tháng", "Lớp", "Họ và tên", "Số buổi", "Đơn giá", "Điều chỉnh",
    "Phải đóng", "Đã đóng", "Còn nợ", "Trạng thái", "Hình thức", "Ngày đóng", "Ghi chú"
  ];
  var rows = [headers];

  var students = payload.students || [];
  var rates = (payload.config && payload.config.rates) || {};
  var sessions = payload.sessions || {};
  var tuition = payload.tuition || {};

  // Gom tất cả các tháng có dữ liệu
  var monthsMap = {};
  Object.keys(sessions).forEach(function(m) { monthsMap[m] = true; });
  Object.keys(tuition).forEach(function(m) { monthsMap[m] = true; });
  var months = Object.keys(monthsMap).sort().reverse();

  months.forEach(function(month) {
    var monthTuition = tuition[month] || {};
    var monthSessions = sessions[month] || {};

    students.forEach(function(s) {
      if (!s.active) return;
      var rec = monthTuition[s.id] || {};
      var classSess = monthSessions[s.className] || [];
      var attCount = 0;
      for (var i = 0; i < classSess.length; i++) {
        if (classSess[i].presentIds && classSess[i].presentIds.indexOf(s.id) !== -1) {
          attCount++;
        }
      }
      var sessCount = typeof rec.manualSessions === "number" ? rec.manualSessions : attCount;
      var rate = s.customRate ? Number(s.customRate) : Number(rates[s.className] || 0);
      var adj = Number(rec.adjustment || 0);
      var expected = Math.max(0, sessCount * rate + adj);
      var paid = Number(rec.amountPaid || 0);
      var remaining = Math.max(0, expected - paid);
      var status = (expected === 0 && paid === 0) || (paid >= expected && expected > 0)
        ? "Đã đóng"
        : (paid > 0 ? "Còn nợ" : "Chưa đóng");

      rows.push([
        month,
        "Lớp " + s.className,
        s.name,
        sessCount,
        rate,
        adj,
        expected,
        paid,
        remaining,
        status,
        rec.method || "",
        rec.paidDate || "",
        rec.note || ""
      ]);
    });
  });

  sheet.getRange(1, 1, rows.length, headers.length).setValues(rows);
  styleHeader(sheet, headers.length);
  if (rows.length > 1) {
    sheet.getRange(2, 5, rows.length - 1, 5).setNumberFormat("#,##0");
  }
  sheet.autoResizeColumns(1, headers.length);
}

function getOrCreateSheet(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  return sheet;
}

function styleHeader(sheet, colCount) {
  var headerRange = sheet.getRange(1, 1, 1, colCount);
  headerRange.setBackground("#1e40af");
  headerRange.setFontColor("#ffffff");
  headerRange.setFontWeight("bold");
  sheet.setFrozenRows(1);
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
