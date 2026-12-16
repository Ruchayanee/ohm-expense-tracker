const STORAGE_KEY = "ohm-expenses-v1";
const SYNC_URL_KEY = "ohm-apps-script-url";
const SYNC_TOKEN_KEY = "ohm-sync-token";
const INSTALL_PROMPT_KEY = "ohm-ios-install-prompt-seen";
const AUTO_REFRESH_DELAY_MS = 1500;
const AUTO_PULL_MS = 20000;
const PULL_TIMEOUT_MS = 15000;
const PUSH_VERIFY_FALLBACK_MS = 15000;
const MAX_IMMEDIATE_PUSH_RETRIES = 2;
const OCR_POLL_MS = 2500;
const OCR_TIMEOUT_MS = 60000;
const view = document.body.dataset.view;
const money = new Intl.NumberFormat("th-TH", { style: "currency", currency: "THB" });
const today = localDateString(new Date());
const PAYEE_KEY = "ohm-payee";
const state = normalizeState(loadState());
let bulkDraft = [];
let slipDraft = null;
let hiddenAt = 0;
let isRefreshingApp = false;
let pushInFlight = false;
let pushFailures = 0;
let verifyTimer = 0;
let payAmountEdited = false;
let pendingPayAmount = 0;
// Slip reading: { id, state: "reading" | "done" | "error", message }
let slipOcr = null;

const syncUrlInput = document.querySelector("#sync-url");
const syncStatus = document.querySelector("#sync-status");
const motherSyncStatus = document.querySelector("#mother-sync-status");

boot();

function boot() {
  if (document.querySelector("#expense-date")) document.querySelector("#expense-date").value = today;
  if (document.querySelector("#bulk-default-date")) document.querySelector("#bulk-default-date").value = today;
  if (document.querySelector("#slip-attached-date")) document.querySelector("#slip-attached-date").value = "";
  if (syncUrlInput) syncUrlInput.value = localStorage.getItem(SYNC_URL_KEY) || window.OHM_APPS_SCRIPT_URL || "";

  bindSync();
  bindChild();
  bindMother();
  bindQrModal();
  bindPay();
  bindAutoRefreshOnAppOpen();
  render();
  bindPressButtons();
  bindScreens(); // after render: the pay screen needs the outstanding amount
  updateSyncStatus();
  autoPull();
  showIosInstallGuide();
}

function bindAutoRefreshOnAppOpen() {
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) refreshAppFromNetwork();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }

    if (document.visibilityState === "visible" && hiddenAt && Date.now() - hiddenAt > AUTO_REFRESH_DELAY_MS) {
      refreshAppFromNetwork();
    }
  });
}

function refreshAppFromNetwork() {
  if (isRefreshingApp) return;
  isRefreshingApp = true;

  const url = new URL(window.location.href);
  url.searchParams.set("fresh", Date.now());
  window.location.replace(url.toString());
}

function bindSync() {
  // The iframe also loads on an error or login page, and its content is cross-origin,
  // so a load only triggers a check: success is shown after the sheet returns the new ids.
  document.querySelector("#sync-frame")?.addEventListener("load", () => {
    if (pushInFlight) verifyPush();
  });

  document.querySelector("#save-sync-url")?.addEventListener("click", () => {
    localStorage.setItem(SYNC_URL_KEY, getSyncUrl());
    updateSyncStatus("บันทึกลิงก์แล้ว");
  });

  document.querySelector("#pull-sync")?.addEventListener("click", pullFromSheet);
  document.querySelector("#push-sync")?.addEventListener("click", () => pushToSheet(false));
}

function bindChild() {
  document.querySelector("#expense-form")?.addEventListener("submit", (event) => {
    event.preventDefault();

    const now = Date.now();
    const expense = {
      id: crypto.randomUUID(),
      date: value("#expense-date"),
      category: value("#category"),
      description: value("#description").trim(),
      amount: toNumber(value("#amount")),
      paid: 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: 0
    };
    state.expenses.push(expense);

    event.target.reset();
    document.querySelector("#expense-date").value = today;
    saveState();
    pushToSheet(true);
    render();
    const saved = document.querySelector("#expense-saved");
    if (saved) {
      saved.textContent = `✓ บันทึก "${expense.description}" ${money.format(expense.amount)} แล้ว · ยอดค้างรวม ${money.format(getOutstandingTotal())}`;
      saved.classList.remove("hidden");
    }
  });

  document.querySelector("#expense-list")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-delete-expense]");
    if (button) deleteExpense(button.dataset.deleteExpense);
  });

  document.querySelector("#analyze-bulk-button")?.addEventListener("click", analyzeBulkExpenses);
  document.querySelector("#save-bulk-button")?.addEventListener("click", saveBulkExpenses);
  document.querySelector("#clear-bulk-button")?.addEventListener("click", clearBulkExpenses);
}

function bindMother() {
  document.querySelector("#transfer-slip")?.addEventListener("change", handleSlipFile);
  document.querySelector("#slip-text")?.addEventListener("input", analyzeSlipText);
  document.querySelector("#transfer-amount")?.addEventListener("input", renderSlipCheck);
  document.querySelector("#mother-refresh-button")?.addEventListener("click", (event) => {
    const button = event.currentTarget;
    button.classList?.add("is-spinning");
    window.setTimeout(() => button.classList?.remove("is-spinning"), 1200);
    pullFromSheet(false);
  });

  document.querySelector("#transfer-form")?.addEventListener("submit", (event) => {
    event.preventDefault();

    if (!slipDraft?.image) {
      alert("กรุณาแนบรูปสลิปก่อนบันทึก");
      return;
    }

    const slipText = value("#slip-text").trim();
    const recipientMatched = isExpectedRecipient(slipText);
    const payeeName = getPayee().name;
    // Text read from the image can be imperfect, so a mismatch asks instead of refusing.
    if (slipText && payeeName && !recipientMatched
      && !confirm(`ไม่พบชื่อ ${payeeName} ในข้อความสลิป\nตรวจในรูปสลิปแล้วว่าโอนถูกบัญชี และต้องการบันทึกต่อใช่ไหม?`)) {
      return;
    }

    const transferAmount = toNumber(value("#transfer-amount"));
    if (!transferAmount) {
      alert("กรุณาใส่ยอดโอนจากสลิป");
      return;
    }

    const slipAmount = extractSlipAmount(slipText);
    if (slipAmount && slipAmount !== transferAmount
      && !confirm(`ยอดในสลิป ${money.format(slipAmount)} ไม่ตรงกับยอดที่กรอก ${money.format(transferAmount)}\nบันทึกยอด ${money.format(transferAmount)} ใช่ไหม?`)) {
      return;
    }

    const duplicate = findDuplicateSlip(slipText);
    if (duplicate
      && !confirm(`สลิปนี้ตรงกับการโอนวันที่ ${duplicate.date} ยอด ${money.format(duplicate.amount)} ที่บันทึกไว้แล้ว\nบันทึกซ้ำใช่ไหม?`)) {
      return;
    }

    recordSlipTransfer(transferAmount, slipText, recipientMatched);
  });

  document.querySelector("#slip-check")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-undo-transfer]");
    if (!button) return;
    deleteTransfer(button.dataset.undoTransfer);
    if (!activeTransfers().some((entry) => entry.id === button.dataset.undoTransfer)) {
      slipOcr = null;
      renderSlipCheck();
    }
  });

  document.querySelector("#transfer-list")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-delete-transfer]");
    if (button) deleteTransfer(button.dataset.deleteTransfer);
  });

  document.querySelector("#export-button")?.addEventListener("click", exportData);
  document.querySelector("#import-button")?.addEventListener("click", () => {
    document.querySelector("#import-file").click();
  });
  document.querySelector("#import-file")?.addEventListener("change", importData);
  document.querySelector("#clear-button")?.addEventListener("click", clearData);
}

function bindQrModal() {
  const modal = document.querySelector("#qr-modal");
  const modalCard = document.querySelector(".media-modal-card");
  const modalImage = document.querySelector("#qr-modal-image");
  const modalDownload = document.querySelector("#qr-modal-download");

  document.querySelectorAll(".qr-preview-button").forEach((button) => {
    button.addEventListener("click", () => {
      if (!modal || !modalImage || !modalDownload) return;
      const src = button.dataset.qrSrc;
      modalCard?.classList.add("qr-only");
      modalImage.src = src;
      modalImage.alt = button.dataset.qrAlt || "QR Code สำหรับโอนเงิน";
      modalDownload.href = src;
      modal.classList.remove("hidden");
    });
  });

  document.querySelector("#qr-modal-close")?.addEventListener("click", closeQrModal);
  modal?.addEventListener("click", (event) => {
    if (event.target === modal) closeQrModal();
  });
}

function closeQrModal() {
  document.querySelector(".media-modal-card")?.classList.remove("qr-only");
  document.querySelector("#qr-modal")?.classList.add("hidden");
}

function loadState() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || { expenses: [], transfers: [] };
  } catch {
    return { expenses: [], transfers: [] };
  }
}

function saveState() {
  reconcileStatePayments(state);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function normalizeState(data) {
  const normalized = {
    expenses: Array.isArray(data?.expenses) ? data.expenses : [],
    transfers: Array.isArray(data?.transfers) ? data.transfers : []
  };

  reconcileStatePayments(normalized);
  return normalized;
}

// Keep in step with reconcilePayments in apps-script/Code.gs.
// Each transfer pays its listed items first. Whatever is left (an overpayment, or an item that was
// already paid) is carried forward as credit and pays the oldest unpaid expenses, including later ones.
// Deleted rows take no part: a deleted transfer pays nothing, and money that paid a deleted expense
// is carried forward like an overpayment.
function reconcileStatePayments(targetState) {
  if (!Array.isArray(targetState.expenses) || !Array.isArray(targetState.transfers)) return;

  for (const expense of targetState.expenses) {
    expense.amount = toNumber(expense.amount);
    expense.paid = isActive(expense) ? toNumber(expense.paid) : 0;
  }

  // With no transfer rows at all, paid is kept as stored (data from before transfers existed).
  // Once any transfer row exists, even a deleted one, paid is always recomputed.
  if (!targetState.transfers.length) return;
  const transfers = activeTransfers(targetState);

  for (const expense of activeExpenses(targetState)) {
    expense.paid = 0;
  }

  for (const transfer of transfers.sort(byCreatedAt)) {
    const items = Array.isArray(transfer.items) ? transfer.items : [];
    const applied = applyTransferItems(targetState, items);
    applyTransferByAmount(targetState, round(Number(transfer.amount || 0) - applied));
  }
}

function isActive(row) {
  return !Number(row?.deletedAt || 0);
}

function activeExpenses(targetState = state) {
  return targetState.expenses.filter(isActive);
}

function activeTransfers(targetState = state) {
  return targetState.transfers.filter(isActive);
}

function applyTransferItems(targetState, items) {
  let total = 0;
  for (const item of items) {
    const expense = targetState.expenses.find((entry) => entry.id === item.expenseId && isActive(entry));
    if (!expense) continue;

    const due = Math.max(0, round(Number(expense.amount || 0) - Number(expense.paid || 0)));
    const applied = Math.max(0, Math.min(due, Number(item.amount || 0)));
    expense.paid = round(Number(expense.paid || 0) + applied);
    total = round(total + applied);
  }
  return total;
}

function applyTransferByAmount(targetState, amount) {
  let remaining = round(amount);
  if (remaining <= 0) return 0;

  for (const expense of getUnpaidExpensesFrom(targetState)) {
    if (remaining <= 0) break;

    const due = Math.max(0, round(Number(expense.amount || 0) - Number(expense.paid || 0)));
    const applied = Math.min(due, remaining);
    expense.paid = round(Number(expense.paid || 0) + applied);
    remaining = round(remaining - applied);
  }
  return remaining;
}

function byCreatedAt(a, b) {
  return Number(a.createdAt || 0) - Number(b.createdAt || 0) || String(a.id).localeCompare(String(b.id));
}

function getUnpaidExpensesFrom(targetState) {
  return activeExpenses(targetState)
    .filter((expense) => Number(expense.amount || 0) > Number(expense.paid || 0))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || byCreatedAt(a, b));
}

function newestFirst(a, b) {
  return Number(b.createdAt || 0) - Number(a.createdAt || 0)
    || String(b.date).localeCompare(String(a.date))
    || String(b.id).localeCompare(String(a.id));
}

function localDateString(date) {
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function value(selector) {
  return document.querySelector(selector)?.value || "";
}

function toNumber(input) {
  return round(Number(String(input || "").replaceAll(",", "")));
}

function round(number) {
  return Math.round(number * 100) / 100;
}

function getUnpaidExpenses() {
  return getUnpaidExpensesFrom(state);
}

function getUnpaidExpensesForDisplay() {
  return getUnpaidExpenses().sort(newestFirst);
}

function getStatus(expense) {
  if (expense.paid >= expense.amount) return "ชำระครบ";
  if (expense.paid > 0) return "ชำระบางส่วน";
  return "ค้างชำระ";
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function expenseHtml(expense, deletable = false) {
  const due = round(expense.amount - expense.paid);
  const deleteButton = deletable
    ? `<button class="item-delete" type="button" data-delete-expense="${escapeHtml(expense.id)}" aria-label="ลบรายการ ${escapeHtml(expense.description)}">ลบ</button>`
    : "";

  return `
    <article class="item">
      <div class="item-top">
        <div>
          <strong>${escapeHtml(expense.description)}</strong>
          <div class="muted">${escapeHtml(expense.date)} · ${escapeHtml(expense.category)}</div>
        </div>
        <div class="amount">${money.format(expense.amount)}</div>
      </div>
      <div class="item-footer">
        <span class="badge">${getStatus(expense)} · ค้าง ${money.format(due)}</span>
        ${deleteButton}
      </div>
    </article>
  `;
}

function transferHtml(transfer, deletable = false) {
  const slip = transfer.slip || {};
  const deleteButton = deletable
    ? `<button class="item-delete" type="button" data-delete-transfer="${escapeHtml(transfer.id)}" aria-label="ลบรายการโอนวันที่ ${escapeHtml(transfer.date)}">ลบ</button>`
    : "";
  const remainingText = typeof slip.remainingAfterTransfer === "number" && slip.remainingAfterTransfer <= 0
    ? "ไม่มียอดค้าง"
    : typeof slip.remainingAfterTransfer === "number"
      ? `คงเหลือ ${money.format(slip.remainingAfterTransfer)}`
      : `ครอบคลุม ${transfer.items.length} รายการ`;
  const slipHtml = slip.image
    ? `<button class="slip-thumb" type="button" data-slip-id="${escapeHtml(transfer.id)}"><img src="${escapeHtml(slip.image)}" alt="สลิปการโอน" /></button>`
    : "";

  return `
    <article class="item">
      <div class="item-top">
        <div>
          <strong>${escapeHtml(transfer.date)}</strong>
          <div class="muted">${escapeHtml(transfer.note || "ไม่มีหมายเหตุ")}</div>
        </div>
        <div class="amount">${money.format(transfer.amount)}</div>
      </div>
      ${slipHtml}
      <div class="item-footer">
        <span class="badge">${escapeHtml(remainingText)}</span>
        ${deleteButton}
      </div>
    </article>
  `;
}

function renderList(selector, html, emptyText) {
  const element = document.querySelector(selector);
  if (element) element.innerHTML = html || `<p class="muted">${emptyText}</p>`;
}

function render() {
  reconcileStatePayments(state);
  const expenses = activeExpenses();
  const total = expenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0);
  const paid = expenses.reduce((sum, expense) => sum + Number(expense.paid || 0), 0);
  const outstanding = getOutstandingTotal();
  const credit = getCreditTotal();
  const newest = [...expenses].sort(newestFirst);
  const unpaid = getUnpaidExpensesForDisplay();
  const transfers = activeTransfers().sort((a, b) => byCreatedAt(b, a));

  setText("#total-expense", money.format(total));
  setText("#paid-total", money.format(paid));
  setText("#outstanding", money.format(outstanding));
  renderCreditNote(credit);
  renderPayCard(outstanding, credit, unpaid.length);
  setText("#expense-count", String(expenses.length));
  // Ohm deletes his own expenses; Mother deletes transfers she recorded.
  renderList("#expense-list", newest.map((expense) => expenseHtml(expense, view === "child")).join(""), "ยังไม่มีรายการ");
  renderList("#unpaid-list", unpaid.map((expense) => expenseHtml(expense)).join(""), "ไม่มีรายการค้างชำระ");
  renderList("#transfer-list", transfers.map((transfer) => transferHtml(transfer, view === "mother")).join(""), "ยังไม่มีประวัติการโอน");
  bindSlipThumbs();
}

// Overpaid money shows as a small line under the outstanding total, so the big number stays on one line.
function renderCreditNote(credit) {
  const card = document.querySelector("#outstanding")?.parentElement;
  if (!card) return;
  let note = card.querySelector(".stat-note");
  if (credit <= 0) {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("span");
    note.className = "stat-note";
    card.appendChild(note);
  }
  note.textContent = `เครดิตคงเหลือ ${money.format(credit)}`;
}

function setText(selector, text) {
  const element = document.querySelector(selector);
  if (element) element.textContent = text;
}

function analyzeBulkExpenses() {
  const text = value("#bulk-expense-text").trim();
  bulkDraft = parseBulkExpenses(text);
  renderBulkAnalysis(bulkDraft);
}

function saveBulkExpenses() {
  if (!bulkDraft.length) return;

  const createdAt = Date.now();
  for (const [index, expense] of bulkDraft.entries()) {
    state.expenses.push({
      id: crypto.randomUUID(),
      date: expense.date,
      category: expense.category,
      description: expense.description,
      amount: expense.amount,
      paid: 0,
      createdAt: createdAt + index,
      updatedAt: createdAt + index,
      deletedAt: 0
    });
  }

  saveState();
  pushToSheet(true);
  render();
  renderBulkAnalysis([], `บันทึกแล้ว ${bulkDraft.length} รายการ รวม ${money.format(sumAmounts(bulkDraft))}`);
  bulkDraft = [];
  const button = document.querySelector("#save-bulk-button");
  if (button) button.disabled = true;
}

function clearBulkExpenses() {
  const input = document.querySelector("#bulk-expense-text");
  if (input) input.value = "";
  bulkDraft = [];
  renderBulkAnalysis([]);
}

function parseBulkExpenses(text) {
  if (!text) return [];

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let activeDate = value("#bulk-default-date") || today;
  const expenses = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/^[\-•–—]\s*/, "").trim();
    const parsedDate = parseThaiDate(line);

    if (parsedDate) {
      activeDate = parsedDate;
      continue;
    }

    const parsedAmount = extractTrailingAmount(line);
    if (!parsedAmount) continue;

    expenses.push({
      date: activeDate,
      category: inferCategory(parsedAmount.description),
      description: parsedAmount.description,
      amount: parsedAmount.amount
    });
  }

  return expenses;
}

function parseThaiDate(line) {
  const match = line.match(/^วันที่\s*(\d{1,2})\s*([ก-๙.]+)\s*$/i);
  if (!match) return "";

  const month = thaiMonthNumber(match[2]);
  if (!month) return "";

  const year = new Date().getFullYear();
  const day = match[1].padStart(2, "0");
  return `${year}-${String(month).padStart(2, "0")}-${day}`;
}

function thaiMonthNumber(monthText) {
  const clean = monthText.replaceAll(".", "").trim().toLowerCase();
  const short = ["มค", "กพ", "มีค", "เมย", "พค", "มิย", "กค", "สค", "กย", "ตค", "พย", "ธค"].indexOf(clean);
  if (short >= 0) return short + 1;
  const english = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(clean.slice(0, 3));
  if (/^[a-z]+$/.test(clean) && english >= 0) return english + 1;
  const months = [
    ["มกรา", "มกราคม"],
    ["กุมภา", "กุมภาพันธ์"],
    ["มีนา", "มีนาคม"],
    ["เมษา", "เมษายน"],
    ["พฤษภา", "พฤษภาคม"],
    ["มิถุนา", "มิถุนายน"],
    ["กรกฎา", "กรกฎาคม"],
    ["สิงหา", "สิงหาคม"],
    ["กันยา", "กันยายน"],
    ["ตุลา", "ตุลาคม"],
    ["พฤศจิกา", "พฤศจิกายน"],
    ["ธันวา", "ธันวาคม"]
  ];

  const index = months.findIndex((aliases) => aliases.some((alias) => clean.startsWith(alias)));
  return index >= 0 ? index + 1 : 0;
}

function extractTrailingAmount(line) {
  const matches = [...line.matchAll(/\d[\d,]*(?:\.\d+)?/g)];
  if (!matches.length) return null;

  const last = matches[matches.length - 1];
  const amount = toNumber(last[0]);
  if (!amount) return null;

  const description = line.slice(0, last.index).replace(/[=:\s]+$/, "").trim();
  return {
    amount,
    description: description || line.replace(last[0], "").trim() || "ไม่ระบุรายละเอียด"
  };
}

function inferCategory(description) {
  const text = description.toLowerCase();

  if (/ข้าว|ปิ้งย่าง|ส้มตำ|ไก่ย่าง|ยำ|กุ๊ก|กุ้ง|อาหาร|กิน/.test(text)) return "อาหาร";
  if (/รถ|ที่จอด|ปะยาง|มอไซต์|มอเตอร์ไซ|ตู้|เดินทาง/.test(text)) return "เดินทาง";
  if (/gpt|แชท|chat/.test(text)) return "การเรียน";
  if (/นาฬิกา|เซอวิส|service|ของใช้/.test(text)) return "ของใช้";
  if (/หมอ|ยา|สุขภาพ/.test(text)) return "สุขภาพ";
  return "อื่น ๆ";
}

function renderBulkAnalysis(items, message = "") {
  const result = document.querySelector("#bulk-analysis");
  const saveButton = document.querySelector("#save-bulk-button");
  if (!result) return;

  if (saveButton) saveButton.disabled = !items.length;

  if (!items.length) {
    result.innerHTML = message ? `<p class="status">${escapeHtml(message)}</p>` : "";
    return;
  }

  const grouped = groupByCategory(items);
  const groupedHtml = Object.entries(grouped)
    .map(([category, total]) => `<span class="summary-pill">${escapeHtml(category)} ${money.format(total)}</span>`)
    .join("");
  const rows = items
    .map((item) => `
      <tr>
        <td>${escapeHtml(item.date)}</td>
        <td>${escapeHtml(item.category)}</td>
        <td>${escapeHtml(item.description)}</td>
        <td class="amount-cell">${money.format(item.amount)}</td>
      </tr>
    `)
    .join("");

  result.innerHTML = `
    <div class="bulk-total">
      <span>อ่านได้ ${items.length} รายการ</span>
      <strong>${money.format(sumAmounts(items))}</strong>
    </div>
    <div class="summary-pills">${groupedHtml}</div>
    <div class="table-wrap">
      <table class="bulk-table">
        <thead>
          <tr>
            <th>วันที่</th>
            <th>หมวด</th>
            <th>รายการ</th>
            <th>ยอด</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function sumAmounts(items) {
  return round(items.reduce((sum, item) => sum + Number(item.amount || 0), 0));
}

function groupByCategory(items) {
  return items.reduce((groups, item) => {
    groups[item.category] = round((groups[item.category] || 0) + Number(item.amount || 0));
    return groups;
  }, {});
}

// Saves a transfer from the attached slip, pays the oldest unpaid items first, and clears the form.
function recordSlipTransfer(transferAmount, slipText, recipientMatched) {
  let remaining = transferAmount;
  const transfer = {
    id: crypto.randomUUID(),
    date: value("#transfer-date"),
    amount: transferAmount,
    note: buildSlipNote(slipText, recipientMatched),
    items: [],
    slip: {
      fileName: slipDraft.fileName,
      image: slipDraft.image,
      attachedDate: slipDraft.attachedDate,
      recipientMatched,
      checkedText: slipText,
      remainingAfterTransfer: getRemainingAfterTransfer(transferAmount)
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: 0
  };

  for (const expense of getUnpaidExpenses()) {
    if (remaining <= 0) break;

    const due = round(expense.amount - expense.paid);
    const applied = Math.min(due, remaining);
    expense.paid = round(expense.paid + applied);
    remaining = round(remaining - applied);
    transfer.items.push({ expenseId: expense.id, amount: applied });
  }

  state.transfers.push(transfer);
  payAmountEdited = false;
  document.querySelector("#transfer-form")?.reset();
  document.querySelector("#slip-attached-date").value = "";
  slipDraft = null;
  slipOcr = null;
  const details = document.querySelector("#slip-details");
  if (details) details.open = false;
  renderSlipPreview();
  renderSlipCheck();
  saveState();
  pushToSheet(true);
  render();
  return transfer;
}

// Mother's shortest path: once the slip has been read, save it straight away when it clearly shows
// the cafe's name, the amount she set out to pay (any amount if she did not start from the pay
// button), a date within the last week, and it is not a slip already recorded. Anything unclear
// opens the form so she can check the picture and save it herself.
function autoRecordSlip() {
  if (!slipDraft?.image) return;
  const text = value("#slip-text").trim();
  const problems = slipProblems(text);
  if (problems.length) {
    slipOcr = { ...slipOcr, state: "check", message: `ยังบันทึกให้ไม่ได้: ${problems.join(" · ")} ตรวจในรูปสลิป แล้วกดบันทึกเอง` };
    openSlipDetails();
    renderSlipCheck();
    return;
  }

  const amount = extractSlipAmount(text);
  document.querySelector("#transfer-amount").value = amount.toFixed(2);
  document.querySelector("#transfer-date").value = parseSlipDate(text);
  const expected = slipDraft.expectedAmount;
  const transfer = recordSlipTransfer(amount, text, true);
  const left = getOutstandingTotal();
  const credit = getCreditTotal();
  slipOcr = {
    state: "saved",
    transferId: transfer.id,
    amount,
    left,
    note: expected && Math.abs(amount - expected) > 0.004 ? `หักตามยอดในสลิป (QR ตั้งไว้ ${money.format(expected)})` : "",
    message: `บันทึกการโอน ${money.format(amount)} แล้ว · ${left > 0 ? `เหลือค้าง ${money.format(left)}` : credit > 0 ? `ไม่มียอดค้าง · เครดิต ${money.format(credit)}` : "ไม่มียอดค้าง"}`
  };
  renderSlipCheck();
}

function slipProblems(text) {
  const problems = [];
  const payeeName = getPayee().name;
  if (!payeeName) problems.push("ยังไม่ได้ตั้งชื่อบัญชีคาเฟ่ใน Apps Script");
  else if (!isExpectedRecipient(text)) problems.push(`ไม่พบชื่อ ${payeeName}`);

  if (!extractSlipAmount(text)) problems.push("ไม่พบยอดเงิน");

  const date = parseSlipDate(text);
  const age = date ? Math.round((Date.parse(localDateString(new Date())) - Date.parse(date)) / 86400000) : NaN;
  if (!date) problems.push("ไม่พบวันที่โอน");
  else if (age < 0) problems.push(`วันที่ในสลิป ${date} ยังไม่ถึง`);
  else if (age > 7) problems.push(`สลิปวันที่ ${date} เก่ากว่า 7 วัน`);

  const duplicate = findDuplicateSlip(text);
  if (duplicate) problems.push(`สลิปนี้บันทึกไปแล้ว (${duplicate.date} ${money.format(duplicate.amount)})`);
  return problems;
}

// The bank's reference number identifies a slip. Without one, the date, time and amount together do.
function slipFingerprint(text) {
  const source = fixThaiVowels(text);
  const ref = source.match(/(?:เลขที่รายการ|รหัสอ้างอิง|เลขที่อ้างอิง|หมายเลขอ้างอิง|ref(?:erence)?\.?(?:\s*no\.?)?)\s*[:：]?\s*([A-Za-z0-9]{10,})/i);
  if (ref) return `ref:${ref[1].toUpperCase()}`;
  const amount = extractSlipAmount(source);
  const date = parseSlipDate(source);
  const time = source.match(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/);
  return amount && date && time ? `at:${date}|${Number(time[1])}:${time[2]}|${amount}` : "";
}

function findDuplicateSlip(text) {
  const key = slipFingerprint(text);
  if (!key) return null;
  return activeTransfers().find((transfer) => slipFingerprint(transfer.slip?.checkedText || "") === key) || null;
}

function openSlipDetails() {
  const details = document.querySelector("#slip-details");
  if (details) details.open = true;
}

async function handleSlipFile(event) {
  const file = event.target.files[0];
  if (!file) {
    slipDraft = null;
    slipOcr = null;
    document.querySelector("#slip-attached-date").value = "";
    renderSlipPreview();
    renderSlipCheck();
    return;
  }

  document.querySelector("#slip-attached-date").value = today;
  slipDraft = {
    fileName: file.name,
    image: await resizeImage(file, 900, 0.72),
    attachedDate: today,
    // From the pay button (or typed before choosing the picture): the slip must show this amount.
    expectedAmount: toNumber(value("#transfer-amount"))
  };
  renderSlipPreview();
  analyzeSlipText();
  // A larger copy for reading: small print on a slip needs more pixels than the stored preview.
  readSlipText(await resizeImage(file, 1600, 0.85));
}

// Sends the slip to Apps Script, which reads it with Google Drive OCR, then asks for the text until it
// is ready. The post goes through its own hidden iframe so it does not mix with data sync.
function readSlipText(image) {
  const syncUrl = getSyncUrl();
  if (!syncUrl || !image) {
    slipOcr = null;
    openSlipDetails();
    renderSlipCheck();
    return;
  }

  const id = crypto.randomUUID();
  slipOcr = { id, state: "reading", message: "กำลังอ่านข้อความจากรูปสลิป..." };
  renderSlipCheck();

  let frame = document.querySelector("#ocr-frame");
  if (!frame) {
    frame = document.createElement("iframe");
    frame.id = "ocr-frame";
    frame.name = "ocr-frame";
    frame.className = "hidden";
    frame.title = "slip reading";
    document.body.appendChild(frame);
  }
  const form = document.createElement("form");
  form.method = "post";
  form.action = syncUrl;
  form.target = "ocr-frame";
  form.className = "hidden";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "payload";
  input.value = JSON.stringify({ action: "ocr", id, image, token: getSyncToken() });
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  form.remove();

  const startedAt = Date.now();
  const poll = () => {
    if (slipOcr?.id !== id) return; // another slip was chosen
    if (Date.now() - startedAt > OCR_TIMEOUT_MS) {
      finishSlipOcr(id, { status: "error", error: "อ่านไม่ทันเวลา" });
      return;
    }
    fetchOcrResult(id, (result) => {
      if (result.status === "pending") window.setTimeout(poll, OCR_POLL_MS);
      else finishSlipOcr(id, result);
    });
  };
  window.setTimeout(poll, OCR_POLL_MS);
}

function fetchOcrResult(id, done) {
  const syncUrl = getSyncUrl();
  const callbackName = `receiveOcr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const script = document.createElement("script");
  const separator = syncUrl.includes("?") ? "&" : "?";
  const token = getSyncToken();
  let finished = false;
  const finish = (result) => {
    if (finished) return;
    finished = true;
    window[callbackName] = () => {};
    script.remove();
    done(result);
  };
  window[callbackName] = (data) => finish(data && data.status ? data : { status: "error", error: data?.error || "ข้อมูลไม่ถูกต้อง" });
  script.onerror = () => finish({ status: "pending" }); // a network hiccup: ask again
  window.setTimeout(() => finish({ status: "pending" }), PULL_TIMEOUT_MS);
  script.src = `${syncUrl}${separator}action=ocr&id=${encodeURIComponent(id)}&callback=${callbackName}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
  document.body.appendChild(script);
}

function finishSlipOcr(id, result) {
  if (slipOcr?.id !== id) return;
  const text = fixThaiVowels(result.text).trim();
  if (result.status !== "done" || !text) {
    const reason = result.status === "done" ? "ไม่พบตัวหนังสือในรูป" : result.error || "เกิดข้อผิดพลาด";
    slipOcr = { id, state: "error", message: `อ่านสลิปไม่ได้ (${reason}) กรอกยอดและวันที่เอง แล้วกดบันทึก` };
    openSlipDetails();
    renderSlipCheck();
    return;
  }

  const textBox = document.querySelector("#slip-text");
  // Do not replace what Mother typed or pasted herself.
  if (textBox && !textBox.value.trim()) textBox.value = text;
  slipOcr = { id, state: "done", message: "อ่านข้อความจากสลิปแล้ว" };
  analyzeSlipText();
  autoRecordSlip();
}

function renderSlipPreview() {
  const preview = document.querySelector("#slip-preview");
  if (!preview) return;

  if (!slipDraft?.image) {
    preview.className = "slip-preview muted hidden";
    preview.textContent = "ยังไม่ได้แนบสลิป";
    return;
  }

  preview.className = "slip-preview";
  preview.innerHTML = `
    <img src="${escapeHtml(slipDraft.image)}" alt="ตัวอย่างสลิปที่แนบ" />
    <span>${escapeHtml(slipDraft.fileName)}</span>
  `;
}

function analyzeSlipText() {
  const text = value("#slip-text");
  const amount = extractSlipAmount(text);
  const slipDate = parseSlipDate(text);
  if (amount && !value("#transfer-amount")) {
    document.querySelector("#transfer-amount").value = amount.toFixed(2);
  }
  if (slipDate) {
    document.querySelector("#transfer-date").value = slipDate;
  }
  renderSlipCheck();
}

function renderSlipCheck() {
  const box = document.querySelector("#slip-check");
  if (!box) return;
  // Once the slip is saved, the picker is no longer needed on the slip screen.
  document.querySelector(".slip-picker")?.classList.toggle("hidden", slipOcr?.state === "saved");

  const amount = toNumber(value("#transfer-amount"));
  const slipText = value("#slip-text").trim();
  const recipientMatched = isExpectedRecipient(slipText);
  const slipDate = parseSlipDate(slipText);
  const remaining = getRemainingAfterTransfer(amount);
  const payeeName = getPayee().name;
  const nameStatus = !slipText
    ? "ยังไม่ได้ตรวจชื่อจากข้อความสลิป"
    : !payeeName
      ? "ยังไม่ได้ตั้งชื่อบัญชีรับเงิน จึงไม่ได้ตรวจชื่อ"
      : recipientMatched
        ? `ชื่อบัญชีตรง: ${payeeName}`
        : "ชื่อบัญชียังไม่ตรง กรุณาตรวจสลิป";
  const overpaid = round(amount - getOutstandingTotal());
  const amountStatus = amount
    ? `ยอดโอน ${money.format(amount)} · ${remaining <= 0 ? "ไม่มียอดค้าง" : `ยอดคงเหลือ ${money.format(remaining)}`}${overpaid > 0 ? ` · โอนเกิน ${money.format(overpaid)} เก็บเป็นเครดิตหักรายการถัดไป` : ""}`
    : "ยังไม่พบยอดโอน";
  const dateStatus = slipDate
    ? `วันที่โอนจากสลิป ${escapeHtml(slipDate)}`
    : value("#transfer-date")
      ? `วันที่โอน ${escapeHtml(value("#transfer-date"))}`
      : "ยังไม่พบวันที่โอนจากสลิป กรุณาเลือกวันที่โอน";
  const attachedDate = slipDraft?.attachedDate || value("#slip-attached-date");
  const attachedStatus = attachedDate ? `วันที่แนบสลิป ${escapeHtml(attachedDate)}` : "ยังไม่ได้แนบสลิป";

  if (slipOcr?.state === "saved") {
    box.className = "slip-check ok slip-done";
    box.innerHTML = `
      <span class="slip-done-mark" aria-hidden="true">✓</span>
      <strong>${escapeHtml(slipOcr.message)}</strong>
      ${slipOcr.note ? `<span>${escapeHtml(slipOcr.note)}</span>` : ""}
      ${hasScreens() ? `<a class="button" href="#home">กลับหน้าแรก</a>` : ""}
      <button type="button" class="light slip-undo" data-undo-transfer="${escapeHtml(slipOcr.transferId)}">บันทึกผิด ยกเลิกรายการนี้</button>
    `;
    return;
  }

  const slipAmount = extractSlipAmount(slipText);
  const amountMismatch = slipAmount && amount && slipAmount !== amount;
  const mismatchStatus = amountMismatch ? `ยอดในสลิป ${money.format(slipAmount)} ไม่ตรงกับยอดที่กรอก` : "";
  const ocrStatus = slipOcr?.message || "";

  box.className = `slip-check ${(slipText && payeeName && !recipientMatched) || amountMismatch || slipOcr?.state === "error" || slipOcr?.state === "check" ? "warning" : amount ? "ok" : ""}`;
  box.innerHTML = `
    ${ocrStatus ? `<span class="slip-ocr-status">${escapeHtml(ocrStatus)}</span>` : ""}
    <strong>${escapeHtml(nameStatus)}</strong>
    <span>${escapeHtml(amountStatus)}</span>
    ${mismatchStatus ? `<strong>${escapeHtml(mismatchStatus)}</strong>` : ""}
    <span>${dateStatus}</span>
    <span>${attachedStatus}</span>
  `;
}

// Slips also carry long reference and account numbers, so only money-shaped numbers count: two
// decimals ("815.00") or followed by บาท / THB. A number labelled จำนวน / ยอด / amount wins; fees are
// skipped. Text that is just one number (typed by hand) is taken as the amount.
// OCR often returns ำ as two characters (ํ + า), e.g. "จํานวน", which would not match "จำนวน".
function fixThaiVowels(text) {
  return String(text || "").replace(/\u0E4D\u0E32/g, "\u0E33");
}

function extractSlipAmount(text) {
  const source = fixThaiVowels(text).replace(/\s+/g, " ");
  const candidates = [];
  const pattern = /(?<![\d,.])(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?![\d,])(?:\.(?!\d))?\s*(บาท|thb|baht)?/gi;
  for (const match of source.matchAll(pattern)) {
    if (!match[2] && !match[3]) continue;
    const amount = toNumber(match[1] + (match[2] || ""));
    if (!(amount > 0)) continue;
    // The label is the text between the previous number and this one, e.g. "จำนวน:" or "ค่าธรรมเนียม".
    const label = source.slice(Math.max(0, match.index - 24), match.index).replace(/^[\s\S]*\d/, "");
    if (/ค่าธรรมเนียม|fee|คงเหลือ|balance/i.test(label)) continue;
    candidates.push({ amount, labelled: /จำนวน|ยอด|amount|total/i.test(label) });
  }
  const best = candidates.find((candidate) => candidate.labelled) || candidates[0];
  if (best) return best.amount;

  const only = source.trim().match(/^(?:฿\s*)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/);
  return only ? toNumber(only[1] + (only[2] || "")) : 0;
}

function parseSlipDate(text) {
  const source = fixThaiVowels(text);
  for (const match of source.matchAll(/(?<!\d)(20\d{2}|25\d{2})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/g)) {
    const date = formatDateParts(match[1], match[2], match[3]);
    if (date) return date;
  }

  for (const match of source.matchAll(/(?<![\d.])(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})(?![\d.])/g)) {
    const date = formatDateParts(match[3], match[2], match[1]);
    if (date) return date;
  }

  // "16 ธ.ค. 69", "22 กรกฎาคม 2569", "16 Dec 2026"
  for (const match of source.matchAll(/(?<!\d)(\d{1,2})\s*([ก-๙.]+|[a-z]{3,9}\.?)\s*(\d{4}|\d{2}(?!\d|:))?/gi)) {
    const month = thaiMonthNumber(match[2]);
    if (!month) continue;
    const date = formatDateParts(match[3] || new Date().getFullYear(), month, match[1]);
    if (date) return date;
  }

  return "";
}

function formatDateParts(yearInput, monthInput, dayInput) {
  let year = Number(yearInput);
  // A two-digit year on a Thai slip is usually Buddhist Era ("69" = 2569 = 2026). Take whichever
  // reading lands nearer to this year.
  if (year < 100) {
    const now = new Date().getFullYear();
    const christian = 2000 + year;
    const buddhist = 2500 + year - 543;
    year = Math.abs(buddhist - now) < Math.abs(christian - now) ? buddhist : christian;
  }
  if (year > 2400) year -= 543;

  const month = Number(monthInput);
  const day = Number(dayInput);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return "";

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Bank slips often shorten the surname ("นาย รัชพล ก." or "นาย รัชพล กุลวิ"). The first name must
// match in full, and what follows it must be the start of the surname. A one-word payee name
// (such as a shop name) must appear in full.
function isExpectedRecipient(text) {
  const payeeName = getPayee().name;
  if (!text || !payeeName) return false;

  const [first, ...rest] = stripNameTitles(payeeName).split(/\s+/).filter(Boolean);
  if (!first) return false;
  const last = rest.join("");
  if (!last) return normalizeThaiName(text).includes(normalizeThaiName(payeeName));

  const tokens = stripNameTitles(text).split(/\s+/).filter(Boolean);
  return tokens.some((token, index) => {
    if (!token.startsWith(first)) return false;
    const shown = (token.slice(first.length) || tokens[index + 1] || "").replace(/[.]+$/, "");
    return shown.length > 0 && last.startsWith(shown);
  });
}

function stripNameTitles(text) {
  return fixThaiVowels(text)
    .toLowerCase()
    .replace(/(^|\s)(นางสาว|น\.ส\.|นาย|นาง)\s*/g, "$1")
    .replace(/\b(mrs|mr|miss|ms)\b\.?\s*/g, "");
}

function normalizeThaiName(text) {
  return stripNameTitles(text).replace(/\s+/g, "");
}

function getRemainingAfterTransfer(amount) {
  reconcileStatePayments(state);
  const outstanding = getOutstandingTotal();
  return round(Math.max(0, outstanding - Number(amount || 0)));
}

function getOutstandingTotal() {
  return round(activeExpenses().reduce((sum, expense) => sum + Math.max(0, Number(expense.amount || 0) - Number(expense.paid || 0)), 0));
}

// Money transferred but not yet matched to any expense. It pays the next expenses Ohm records.
function getCreditTotal() {
  const transfers = activeTransfers();
  if (!transfers.length) return 0;
  const transferred = transfers.reduce((sum, transfer) => sum + Number(transfer.amount || 0), 0);
  const paid = activeExpenses().reduce((sum, expense) => sum + Number(expense.paid || 0), 0);
  return round(Math.max(0, transferred - paid));
}

function buildSlipNote(slipText, recipientMatched) {
  const parts = ["แนบสลิป"];
  parts.push(recipientMatched ? "ตรวจชื่อบัญชีตรง" : "ยังไม่ได้ตรวจชื่อจากข้อความสลิป");
  if (slipDraft?.attachedDate) parts.push(`แนบวันที่ ${slipDraft.attachedDate}`);
  if (slipText) parts.push("มีข้อความสลิป");
  return parts.join(" · ");
}

function resizeImage(file, maxSize, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const image = new Image();
      image.onerror = reject;
      image.onload = () => {
        const ratio = Math.min(1, maxSize / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.width * ratio);
        canvas.height = Math.round(image.height * ratio);
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      image.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function bindSlipThumbs() {
  document.querySelectorAll(".slip-thumb").forEach((button) => {
    button.addEventListener("click", () => {
      const transfer = state.transfers.find((item) => item.id === button.dataset.slipId);
      const modal = document.querySelector("#qr-modal");
      const image = document.querySelector("#qr-modal-image");
      const download = document.querySelector("#qr-modal-download");
      if (!transfer?.slip?.image || !modal || !image || !download) return;
      document.querySelector(".media-modal-card")?.classList.remove("qr-only");
      image.src = transfer.slip.image;
      image.alt = "สลิปการโอน";
      download.href = transfer.slip.image;
      download.download = `ohm-transfer-slip-${transfer.date || today}.jpg`;
      modal.classList.remove("hidden");
    });
  });
}

function getSyncUrl() {
  return (syncUrlInput?.value || localStorage.getItem(SYNC_URL_KEY) || window.OHM_APPS_SCRIPT_URL || "").trim();
}

function updateSyncStatus(message) {
  const syncUrl = getSyncUrl();
  const text = message || (syncUrl ? "พร้อมซิงก์กับ Google Sheet" : "ยังไม่ได้ตั้งค่าลิงก์");
  if (syncStatus) syncStatus.textContent = text;
  if (motherSyncStatus) motherSyncStatus.textContent = text;
}

function getSyncToken() {
  return (localStorage.getItem(SYNC_TOKEN_KEY) || window.OHM_SYNC_TOKEN || "").trim();
}

function timeNow() {
  return new Date().toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
}

// Both sides pull: Ohm's side needs Mother's transfers for the paid and outstanding totals.
function autoPull() {
  if (!getSyncUrl()) return;
  window.setTimeout(() => pullFromSheet(true), 250);
  window.setInterval(() => {
    if (document.visibilityState === "visible") pullFromSheet(true);
  }, AUTO_PULL_MS);
}

function pushToSheet(silent, isRetry = false) {
  const syncUrl = getSyncUrl();

  if (!syncUrl) {
    updateSyncStatus(silent ? "บันทึกในเครื่องแล้ว (ยังไม่ได้ตั้งค่าลิงก์ซิงก์)" : "กรุณาวางลิงก์ Apps Script ก่อน");
    return;
  }

  if (!isRetry) pushFailures = 0;
  localStorage.setItem(SYNC_URL_KEY, syncUrl);
  reconcileStatePayments(state);
  document.querySelector("#sync-form").action = syncUrl;
  document.querySelector("#sync-payload").value = JSON.stringify({
    token: getSyncToken(),
    expenses: state.expenses,
    transfers: state.transfers.map(transferForSync),
    updatedAt: new Date().toISOString()
  });
  pushInFlight = true;
  window.clearTimeout(verifyTimer);
  // If the iframe never loads (offline, blocked), still check the sheet after a while.
  verifyTimer = window.setTimeout(verifyPush, PUSH_VERIFY_FALLBACK_MS);
  document.querySelector("#sync-form").submit();

  updateSyncStatus(view === "child" ? "บันทึกในเครื่องแล้ว กำลังส่งให้ฝั่งแม่..." : "บันทึกในเครื่องแล้ว กำลังส่งไป Google Sheet...");
}

function verifyPush() {
  window.clearTimeout(verifyTimer);
  verifyTimer = 0;
  pullFromSheet(true, { verify: true });
}

function transferForSync(transfer) {
  const slip = transfer.slip || {};
  return {
    ...transfer,
    slip: slip.fileName ? {
      fileName: slip.fileName,
      attachedDate: slip.attachedDate || "",
      recipientMatched: Boolean(slip.recipientMatched),
      checkedText: slip.checkedText || "",
      remainingAfterTransfer: typeof slip.remainingAfterTransfer === "number" ? slip.remainingAfterTransfer : ""
    } : null
  };
}

// Merge rows from the sheet into local state by id instead of replacing it. For a row on both
// sides the newer updatedAt wins, so a delete made here is not undone by an older copy from the
// sheet. Rows only here, or newer here (still sending, or a failed send), are kept and counted.
// Slip images live only on the device that attached them, so they are kept too.
// Returns how many local rows the sheet is missing or has an older copy of.
function mergeRemoteState(remote) {
  let unsynced = 0;
  const version = (row) => Number(row?.updatedAt || 0);
  const merge = (localRows, remoteRows, keepImage) => {
    const local = new Map(localRows.map((row) => [String(row.id), row]));
    const merged = remoteRows.map((remoteRow) => {
      const id = String(remoteRow.id);
      const localRow = local.get(id);
      local.delete(id);
      if (localRow && version(localRow) > version(remoteRow)) {
        unsynced += 1;
        return localRow;
      }
      return keepImage ? withLocalSlipImage(remoteRow, localRow) : remoteRow;
    });
    unsynced += local.size;
    return [...merged, ...local.values()];
  };

  state.expenses = merge(state.expenses, Array.isArray(remote.expenses) ? remote.expenses : [], false);
  state.transfers = merge(state.transfers, Array.isArray(remote.transfers) ? remote.transfers : [], true);
  return unsynced;
}

function withLocalSlipImage(remoteTransfer, localTransfer) {
  const image = localTransfer?.slip?.image;
  if (!image || remoteTransfer.slip?.image) return remoteTransfer;
  return { ...remoteTransfer, slip: { ...(remoteTransfer.slip || {}), image } };
}

// A delete keeps the row with deletedAt set, so the other side and the sheet learn about it.
function markDeleted(row) {
  const now = Date.now();
  row.deletedAt = now;
  row.updatedAt = Math.max(now, Number(row.updatedAt || 0) + 1);
}

function deleteExpense(id) {
  const expense = activeExpenses().find((entry) => String(entry.id) === String(id));
  if (!expense) return;

  const label = `${expense.description} ${money.format(expense.amount)}`;
  const message = expense.paid > 0
    ? `ลบ "${label}" ใช่ไหม?\nหม่าม๊าโอนชำระรายการนี้แล้ว ${money.format(expense.paid)} ยอดนี้จะกลายเป็นเครดิตหักรายการอื่นแทน`
    : `ลบ "${label}" ใช่ไหม?\nรายการจะหายจากทั้งฝั่งโอมและฝั่งแม่`;
  if (!confirm(message)) return;

  markDeleted(expense);
  saveState();
  pushToSheet(true);
  render();
}

function deleteTransfer(id) {
  const transfer = activeTransfers().find((entry) => String(entry.id) === String(id));
  if (!transfer) return;

  const message = `ลบรายการโอน ${money.format(transfer.amount)} วันที่ ${transfer.date} ใช่ไหม?\nยอดที่ตัดไปจะกลับมาเป็นยอดค้าง`;
  if (!confirm(message)) return;

  markDeleted(transfer);
  saveState();
  pushToSheet(true);
  render();
}

function pullFromSheet(silent = false, options = {}) {
  const syncUrl = getSyncUrl();

  if (!syncUrl) {
    if (!silent) updateSyncStatus("กรุณาวางลิงก์ Apps Script ก่อน");
    return;
  }

  localStorage.setItem(SYNC_URL_KEY, syncUrl);
  const callbackName = `receiveSheetData_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const script = document.createElement("script");
  const separator = syncUrl.includes("?") ? "&" : "?";
  const token = getSyncToken();
  let finished = false;

  const finish = () => {
    finished = true;
    window.clearTimeout(timeoutId);
    // A late JSONP response must still find a function, so leave a no-op behind.
    window[callbackName] = () => {};
    script.remove();
  };

  const fail = (message) => {
    if (finished) return;
    finish();
    if (options.verify || pushInFlight) {
      pushInFlight = false;
      updateSyncStatus(`${message} ข้อมูลยังอยู่ในเครื่อง จะลองส่งใหม่อัตโนมัติ`);
    } else if (!silent) {
      updateSyncStatus(message);
    }
  };

  const timeoutId = window.setTimeout(() => fail("ติดต่อ Google Sheet ไม่ทันเวลา"), PULL_TIMEOUT_MS);

  window[callbackName] = (data) => {
    if (finished) return;
    if (!data || data.error) {
      fail(data?.error === "unauthorized" ? "รหัสซิงก์ไม่ถูกต้อง" : "ข้อมูลจาก Google Sheet ไม่ถูกต้อง");
      return;
    }
    finish();
    savePayee(data.payee);
    const unsynced = mergeRemoteState(data);
    saveState();
    render();
    handleSyncResult(unsynced, options.verify);
  };

  script.onerror = () => fail(silent || options.verify ? "ติดต่อ Google Sheet ไม่ได้" : "ดึงข้อมูลไม่ได้ กรุณาตรวจอินเทอร์เน็ตหรือลิงก์ Apps Script");

  script.src = `${syncUrl}${separator}action=load&callback=${callbackName}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
  document.body.appendChild(script);
  if (!silent) updateSyncStatus("กำลังดึงข้อมูลจาก Google Sheet...");
}

function handleSyncResult(unsynced, isVerify) {
  if (!unsynced) {
    if (pushInFlight || isVerify) {
      pushInFlight = false;
      pushFailures = 0;
      updateSyncStatus(view === "child"
        ? `ส่งข้อมูลให้ฝั่งแม่แล้ว (ยืนยันจากชีต ${timeNow()})`
        : `บันทึกลง Google Sheet แล้ว (ยืนยันจากชีต ${timeNow()})`);
      return;
    }
    updateSyncStatus(`อัปเดตล่าสุด ${timeNow()}`);
    return;
  }

  // A routine pull while a send is still on its way: wait for that send's own check.
  if (pushInFlight && !isVerify) return;

  pushInFlight = false;
  if (isVerify) pushFailures += 1;

  if (!isVerify || pushFailures <= MAX_IMMEDIATE_PUSH_RETRIES) {
    updateSyncStatus(`ยังไม่พบ ${unsynced} รายการในชีต กำลังส่งใหม่...`);
    pushToSheet(true, true);
    return;
  }

  updateSyncStatus(`ยังส่งไม่สำเร็จ ${unsynced} รายการ ข้อมูลยังอยู่ในเครื่อง จะลองใหม่อัตโนมัติ`);
}

// Where Mother's money goes: the cafe's PromptPay. Set in Code.gs (PROMPTPAY_ID, PAYEE_NAME) and sent
// with the data, so the number is not in the public pages. config.js can set it for local testing.
function getPayee() {
  let stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(PAYEE_KEY)) || {};
  } catch {
    stored = {};
  }
  return {
    promptPayId: normalizePayeeId(stored.promptPayId || window.OHM_PROMPTPAY_ID || ""),
    name: String(stored.name || window.OHM_PAYEE_NAME || "").trim()
  };
}

function normalizePayeeId(raw) {
  return window.OhmPromptPay?.normalisePromptPayId(raw) || "";
}

function savePayee(payee) {
  if (!payee || typeof payee !== "object") return;
  const next = { promptPayId: normalizePayeeId(payee.promptPayId), name: String(payee.name || "").trim() };
  if (!next.promptPayId && !next.name) return;
  localStorage.setItem(PAYEE_KEY, JSON.stringify(next));
}

function maskPromptPayId(id) {
  if (!id) return "";
  return id.length === 10 ? `xxx-xxx-${id.slice(-4)}` : `x-xxxx-xxxxx-${id.slice(-3, -1)}-${id.slice(-1)}`;
}

function bindPay() {
  const amountInput = document.querySelector("#pay-amount");
  if (!amountInput) return;

  amountInput.addEventListener("input", () => {
    payAmountEdited = true;
    updatePayButton();
    if (currentScreen() === "pay") refreshPayQr();
  });
  document.querySelector("#pay-button")?.addEventListener("click", openPayModal);
  document.querySelector("#pay-modal-close")?.addEventListener("click", closePayModal);
  document.querySelector("#pay-modal")?.addEventListener("click", (event) => {
    if (event.target.id === "pay-modal") closePayModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closePayModal();
  });
  document.querySelector("#pay-done-button")?.addEventListener("click", startSlipForPayment);
  document.querySelector("#pay-share-button")?.addEventListener("click", shareQr);
}

// Sends the QR picture through the phone's share sheet (LINE and so on). Where sharing files is not
// supported, saves the picture instead.
async function shareQr() {
  const link = document.querySelector("#pay-qr-download");
  if (!link?.href || link.getAttribute("href") === "#") return;
  try {
    const blob = await fetch(link.href).then((response) => response.blob());
    const file = new File([blob], link.download || "ohm-promptpay.png", { type: "image/png" });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: document.querySelector("#pay-modal-title")?.textContent || "QR พร้อมเพย์" });
      return;
    }
  } catch (error) {
    if (error?.name === "AbortError") return; // closed the share sheet
  }
  link.click();
}

function renderPayCard(outstanding, credit, unpaidCount) {
  const card = document.querySelector("#pay-card");
  if (!card) return;

  const big = document.querySelector("#pay-outstanding");
  big.textContent = money.format(outstanding);
  big.classList.toggle("is-clear", outstanding <= 0);
  setText("#pay-summary", outstanding > 0
    ? `ค้าง ${unpaidCount} รายการ`
    : credit > 0 ? `ไม่มียอดค้าง · มีเครดิต ${money.format(credit)}` : "ไม่มียอดค้าง");

  // Follow the latest outstanding until Mother types her own amount.
  const amountInput = document.querySelector("#pay-amount");
  if (amountInput && (!payAmountEdited || !amountInput.value)) {
    amountInput.value = outstanding > 0 ? outstanding.toFixed(2) : "";
    payAmountEdited = false;
  }

  const payee = getPayee();
  setText("#pay-payee", payee.promptPayId
    ? `โอนเข้าพร้อมเพย์ของคาเฟ่${payee.name ? ` ${payee.name}` : ""} (${maskPromptPayId(payee.promptPayId)})`
    : "ยังไม่ได้ตั้งค่าพร้อมเพย์ของคาเฟ่ (PROMPTPAY_ID ใน Apps Script)");
  updatePayButton();
  if (currentScreen() === "pay") refreshPayQr();
}

function updatePayButton() {
  const button = document.querySelector("#pay-button");
  if (!button) return;
  const amount = toNumber(value("#pay-amount"));
  button.disabled = !getPayee().promptPayId || !(amount > 0);
}

// Draws the PromptPay QR for the amount in #pay-amount. Returns false when there is nothing to pay.
function refreshPayQr() {
  const payee = getPayee();
  const amount = toNumber(value("#pay-amount"));
  if (!payee.promptPayId || !(amount > 0)) return false;

  let image;
  try {
    image = window.OhmPromptPay.qrDataUrl(window.OhmPromptPay.promptPayPayload(payee.promptPayId, Math.round(amount * 100)), 10);
  } catch (error) {
    alert(`สร้าง QR ไม่ได้: ${error.message}`);
    return false;
  }

  pendingPayAmount = amount;
  const qr = document.querySelector("#pay-qr-image");
  qr.src = image;
  qr.alt = `QR พร้อมเพย์ ${money.format(amount)}`;
  const download = document.querySelector("#pay-qr-download");
  download.href = image;
  download.download = `ohm-promptpay-${amount.toFixed(2)}.png`;
  setText("#pay-modal-title", money.format(amount));
  setText("#pay-modal-payee", `${payee.name || "พร้อมเพย์ของคาเฟ่"} · ${maskPromptPayId(payee.promptPayId)}`);
  return true;
}

function openPayModal() {
  if (!refreshPayQr()) return;
  if (hasScreens()) {
    goToScreen("pay");
    return;
  }
  document.querySelector("#pay-modal").classList.remove("hidden");
  document.querySelector("#pay-done-button")?.focus();
}

function closePayModal() {
  document.querySelector("#pay-modal")?.classList.add("hidden");
}

// After paying, the transfer is recorded the usual way: attach the slip. The amount is filled in.
function startSlipForPayment() {
  closePayModal();
  const amountInput = document.querySelector("#transfer-amount");
  if (amountInput && pendingPayAmount) amountInput.value = pendingPayAmount.toFixed(2);
  const dateInput = document.querySelector("#transfer-date");
  if (dateInput && !dateInput.value) dateInput.value = localDateString(new Date());
  renderSlipCheck();
  if (hasScreens()) goToScreen("slip");
  else document.querySelector("#transfer-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
  // Still inside the tap, so the phone lets the photo picker open.
  document.querySelector("#transfer-slip")?.click();
}

// Mother's page is split into screens (home, pay, slip, details, invoice) shown one at a time. The
// address keeps the screen (#pay, #details...), so the phone's back gesture returns to the last one.
function hasScreens() {
  return Boolean(document.querySelector("[data-screen]"));
}

function currentScreen() {
  return document.body?.dataset?.currentScreen || "";
}

function bindScreens() {
  if (!hasScreens()) return;
  window.addEventListener("popstate", showScreenFromAddress);
  window.addEventListener("hashchange", showScreenFromAddress);
  showScreenFromAddress();
}

function showScreenFromAddress() {
  showScreen((location.hash || "#home").slice(1));
}

function showScreen(name) {
  const screens = [...document.querySelectorAll("[data-screen]")];
  const target = screens.find((screen) => screen.dataset.screen === name) || screens.find((screen) => screen.dataset.screen === "home");
  if (!target) return;
  // The QR needs the payee and an amount; without them there is nothing to show on the pay screen.
  if (target.dataset.screen === "pay" && !refreshPayQr()) {
    showScreen("home");
    return;
  }
  const changed = document.body.dataset.currentScreen !== target.dataset.screen;
  screens.forEach((screen) => screen.classList.toggle("hidden", screen !== target));
  document.body.dataset.currentScreen = target.dataset.screen;
  if (target.dataset.screen === "invoice") window.renderInvoice?.();
  if (changed) window.scrollTo(0, 0);
}

// The big buttons press down under the finger (CSS :active / .is-pressed). Phones only show :active
// with a touch listener, and a tap is so short the press would not be seen, so the home buttons
// hold their action for a moment while the button goes down and the icon pops back.
function bindPressButtons() {
  const pressDelayMs = 140;
  const buttons = [...document.querySelectorAll(".home-button, .pay-done-button, .invoice-link")];
  if (!buttons.length) return;
  document.addEventListener("touchstart", () => {}, { passive: true });

  buttons.forEach((button) => {
    const release = () => button.classList.remove("is-pressed");
    button.addEventListener("pointerdown", () => button.classList.add("is-pressed"));
    ["pointerup", "pointercancel", "pointerleave"].forEach((type) => button.addEventListener(type, release));
    button.addEventListener("animationend", () => button.classList.remove("was-pressed"));

    // Only the home buttons wait: "โอนแล้ว แนบสลิป" must open the photo picker inside the tap itself.
    if (!button.classList.contains("home-button")) return;
    button.addEventListener("click", (event) => {
      if (button.dataset.pressReady === "1") {
        delete button.dataset.pressReady;
        return;
      }
      if (button.disabled) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      button.classList.add("is-pressed");
      window.setTimeout(() => {
        button.classList.remove("is-pressed");
        button.classList.remove("was-pressed");
        void button.offsetWidth; // restart the pop
        button.classList.add("was-pressed");
        button.dataset.pressReady = "1";
        button.click();
      }, pressDelayMs);
    }, true);
  });
}

function goToScreen(name) {
  if (location.hash !== `#${name}`) history.pushState(null, "", `#${name}`);
  showScreen(name);
}

function exportData() {
  const file = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = `ohm-expenses-${today}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function importData(event) {
  const file = event.target.files[0];
  if (!file) return;

  let imported;
  try {
    imported = JSON.parse(await file.text());
  } catch {
    alert("อ่านไฟล์ไม่ได้ กรุณาเลือกไฟล์ที่ได้จากปุ่มดาวน์โหลดข้อมูล");
    return;
  } finally {
    event.target.value = "";
  }

  const count = restoreFromBackup(imported);
  updateSyncStatus(`นำเข้าแล้ว ${count} รายการ`);
}

// Rows in the file come back as they were in the file (deleted ones stay deleted). They are given a
// new updatedAt so they win over the sheet's copy. Rows not in the file are left as they are.
function restoreFromBackup(imported) {
  const now = Date.now();
  const restore = (rows) => (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.id)
    .map((row) => ({ ...row, deletedAt: Number(row.deletedAt || 0), updatedAt: now }));
  const upsert = (current, rows) => {
    const byId = new Map(current.map((row) => [String(row.id), row]));
    rows.forEach((row) => byId.set(String(row.id), row));
    return [...byId.values()];
  };

  const expenses = restore(imported?.expenses);
  const transfers = restore(imported?.transfers);
  state.expenses = upsert(state.expenses, expenses);
  state.transfers = upsert(state.transfers, transfers);
  saveState();
  render();
  pushToSheet(true);
  return expenses.length + transfers.length;
}

function clearData() {
  if (!confirm("ล้างข้อมูลทั้งหมดใช่ไหม?\nรายการจะหายจากทั้งฝั่งโอมและฝั่งแม่ ควรกดดาวน์โหลดข้อมูลเก็บไว้ก่อน ถ้าต้องการกู้คืนให้ใช้ปุ่มนำเข้าข้อมูล")) return;
  activeExpenses().forEach(markDeleted);
  activeTransfers().forEach(markDeleted);
  saveState();
  pushToSheet(true);
  render();
}

function showIosInstallGuide() {
  const isAppleTouchDevice = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;

  if (!isAppleTouchDevice || isStandalone || localStorage.getItem(INSTALL_PROMPT_KEY)) return;

  const appName = view === "child" ? "ค่าใช้จ่าย" : "โอม";
  const guide = document.createElement("aside");
  guide.className = "install-guide";
  guide.setAttribute("role", "dialog");
  guide.setAttribute("aria-label", `วิธีเพิ่มแอป${appName}ไปหน้าโฮม`);
  guide.innerHTML = `
    <div class="install-card">
      <button class="install-close" type="button" aria-label="ปิดคำแนะนำ">×</button>
      <div class="install-icon">${appName}</div>
      <p class="eyebrow">ใช้ง่ายเหมือนแอป</p>
      <h2>เพิ่ม “${appName}” ไว้หน้าโฮม iPhone</h2>
      <ol>
        <li>กดปุ่มแชร์ <span class="share-mark">□↑</span> ด้านล่างของ Safari</li>
        <li>เลื่อนหาเมนู “เพิ่มไปยังหน้าจอโฮม”</li>
        <li>กด “เพิ่ม” แล้วเปิด${appName}จากหน้าโฮมได้เลย</li>
      </ol>
      <button class="install-done" type="button">เข้าใจแล้ว</button>
    </div>
  `;

  const closeGuide = () => {
    localStorage.setItem(INSTALL_PROMPT_KEY, "1");
    guide.remove();
  };

  guide.querySelector(".install-close").addEventListener("click", closeGuide);
  guide.querySelector(".install-done").addEventListener("click", closeGuide);
  document.body.appendChild(guide);
}
