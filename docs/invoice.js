// A4 invoice for Mother's "ตรวจรายละเอียด" page: shown as HTML (printed with the browser's print),
// and drawn page by page onto a canvas for "ดาวน์โหลด PDF". The PDF holds one JPEG per page, so Thai
// text looks the same as on screen without embedding fonts. Uses app.js globals (state, money, ...).
(function () {
  const sheet = document.querySelector("#invoice-sheet");
  if (!sheet) return;

  const FONT = '"Sarabun", "Thonburi", "Noto Sans Thai", "Leelawadee UI", sans-serif';
  const COLORS = { navy: "#0b1730", muted: "#6e6a63", line: "#d8c6a6", soft: "#fff8ec", head: "#efe3d0", stripe: "#fbf6ec", red: "#b3261e", redSoft: "#fdecea" };

  document.querySelector("#invoice-print-button")?.addEventListener("click", () => {
    window.renderInvoice();
    window.print();
  });
  document.querySelector("#invoice-pdf-button")?.addEventListener("click", downloadPdf);

  function invoiceData() {
    reconcileStatePayments(state);
    const expenses = activeExpenses();
    const unpaid = expenses
      .map((expense) => ({ ...expense, due: round(Number(expense.amount || 0) - Number(expense.paid || 0)) }))
      .filter((expense) => expense.due > 0)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.createdAt || 0) - Number(b.createdAt || 0));
    const issueDate = localDateString(new Date());
    const outstanding = getOutstandingTotal();
    const payee = getPayee();
    let qr = "";
    if (payee.promptPayId && outstanding > 0 && window.OhmPromptPay) {
      try {
        qr = window.OhmPromptPay.qrDataUrl(window.OhmPromptPay.promptPayPayload(payee.promptPayId, Math.round(outstanding * 100)), 8);
      } catch {
        qr = "";
      }
    }
    return {
      number: `INV-${issueDate.replaceAll("-", "")}`,
      issueDate,
      unpaid,
      total: round(expenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0)),
      paid: round(expenses.reduce((sum, expense) => sum + Number(expense.paid || 0), 0)),
      outstanding,
      credit: getCreditTotal(),
      payee,
      qr
    };
  }

  const longDate = (text) => thaiDate(text, { day: "numeric", month: "long", year: "numeric" });
  const shortDate = (text) => thaiDate(text, { day: "numeric", month: "short", year: "2-digit" });
  function thaiDate(text, options) {
    const date = new Date(`${text}T00:00:00`);
    return Number.isNaN(date.getTime()) ? String(text || "-") : date.toLocaleDateString("th-TH", options);
  }

  // ---------- HTML (screen + print) ----------
  window.renderInvoice = function renderInvoice() {
    const data = invoiceData();
    const rows = data.unpaid.map((expense, index) => `
      <tr>
        <td class="center">${index + 1}</td>
        <td>${escapeHtml(shortDate(expense.date))}</td>
        <td>${escapeHtml(expense.description || "-")}<span class="inv-category">${escapeHtml(expense.category || "")}</span></td>
        <td class="right">${money.format(expense.amount)}</td>
        <td class="right">${money.format(expense.paid || 0)}</td>
        <td class="right">${money.format(expense.due)}</td>
      </tr>`).join("");
    const payBlock = data.qr
      ? `<section class="inv-pay">
          <img src="${data.qr}" alt="QR พร้อมเพย์ ${money.format(data.outstanding)}" />
          <div>
            <strong>ชำระผ่านพร้อมเพย์</strong>
            <p>${escapeHtml(data.payee.name || "พร้อมเพย์ของคาเฟ่")} · ${escapeHtml(maskPromptPayId(data.payee.promptPayId))}</p>
            <p class="muted">สแกน QR นี้ในแอปธนาคาร ยอด ${money.format(data.outstanding)} จะขึ้นให้เอง</p>
          </div>
        </section>`
      : `<section class="inv-pay inv-clear"><strong>${data.outstanding > 0 ? "ยังไม่ได้ตั้งค่าพร้อมเพย์ของคาเฟ่" : "ไม่มียอดค้างชำระ"}</strong></section>`;

    sheet.innerHTML = `
      <header class="inv-head">
        <div>
          <h1>ใบแจ้งหนี้</h1>
          <p class="muted">ค่าใช้จ่ายของโอม</p>
        </div>
        <dl>
          <dt>เลขที่</dt><dd>${escapeHtml(data.number)}</dd>
          <dt>วันที่ออก</dt><dd>${escapeHtml(longDate(data.issueDate))}</dd>
        </dl>
      </header>
      <section class="inv-parties">
        <div><span>ผู้แจ้งหนี้</span><strong>โอม</strong></div>
        <div><span>ผู้ชำระ</span><strong>หม่าม๊า</strong></div>
      </section>
      <section class="inv-totals">
        <div><span>ค่าใช้จ่ายทั้งหมด</span><strong>${money.format(data.total)}</strong></div>
        <div><span>ชำระแล้ว</span><strong>${money.format(data.paid)}</strong></div>
        <div class="inv-due"><span>ยอดที่ต้องชำระ</span><strong>${money.format(data.outstanding)}</strong></div>
      </section>
      <table class="inv-table">
        <thead><tr><th class="center">#</th><th>วันที่</th><th>รายการ</th><th class="right">ยอด</th><th class="right">ชำระแล้ว</th><th class="right">คงค้าง</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="center muted">ไม่มีรายการค้างชำระ</td></tr>`}</tbody>
        <tfoot><tr><td colspan="5" class="right">รวมยอดค้างชำระ (${data.unpaid.length} รายการ)</td><td class="right">${money.format(data.outstanding)}</td></tr></tfoot>
      </table>
      ${payBlock}
      <p class="inv-note muted">ออกจากระบบติดตามค่าใช้จ่ายของโอม ข้อมูล ณ วันที่ ${escapeHtml(longDate(data.issueDate))}${data.credit > 0 ? ` · มีเครดิตคงเหลือ ${money.format(data.credit)}` : ""}</p>
    `;
    return data;
  };

  // ---------- PDF ----------
  async function downloadPdf() {
    const button = document.querySelector("#invoice-pdf-button");
    const label = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = "กำลังสร้าง PDF...";
    }
    try {
      const data = window.renderInvoice();
      await document.fonts?.load?.(`24px ${FONT}`).catch(() => null);
      await document.fonts?.ready;
      const canvases = await drawPages(data);
      const pages = [];
      for (const canvas of canvases) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
        pages.push({ bytes: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height });
      }
      const pdf = new Blob([buildPdf(pages)], { type: "application/pdf" });
      await savePdf(pdf, `ใบแจ้งหนี้-โอม-${data.issueDate}.pdf`);
    } catch (error) {
      alert(`สร้าง PDF ไม่ได้: ${error.message}`);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = label;
      }
    }
  }

  async function savePdf(blob, fileName) {
    const file = new File([blob], fileName, { type: "application/pdf" });
    // Phones: the share sheet has "Save to Files" / print. Computers: a normal download.
    if (/iPhone|iPad|Android/i.test(navigator.userAgent) && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: fileName });
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // A4 at 150 dpi.
  const W = 1240;
  const H = 1754;
  const M = 90;
  const ROW = 48;
  const COLS = [
    { key: "no", label: "#", width: 70, align: "center" },
    { key: "date", label: "วันที่", width: 150 },
    { key: "item", label: "รายการ", width: 390 },
    { key: "amount", label: "ยอด", width: 150, align: "right" },
    { key: "paid", label: "ชำระแล้ว", width: 150, align: "right" },
    { key: "due", label: "คงค้าง", width: 150, align: "right" }
  ];

  async function drawPages(data) {
    const qrImage = data.qr ? await loadImage(data.qr) : null;
    const pages = [];
    let ctx;
    let y;

    const newPage = (first, withTable = true) => {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, W, H);
      ctx.textBaseline = "middle";
      pages.push(canvas);
      y = first ? drawHeader(ctx, data) : drawContinuedHeader(ctx, data);
      if (withTable) y = drawTableHead(ctx, y);
    };

    newPage(true);
    const bottom = H - M - 50;
    if (!data.unpaid.length) {
      text(ctx, "ไม่มีรายการค้างชำระ", W / 2, y + ROW / 2, { size: 22, color: COLORS.muted, align: "center" });
      y += ROW;
    }
    data.unpaid.forEach((expense, index) => {
      if (y + ROW > bottom) newPage(false);
      if (index % 2) {
        ctx.fillStyle = COLORS.stripe;
        ctx.fillRect(M, y, W - 2 * M, ROW);
      }
      const item = expense.category ? `${expense.description || "-"} · ${expense.category}` : expense.description || "-";
      drawRow(ctx, y, {
        no: String(index + 1),
        date: shortDate(expense.date),
        item,
        amount: money.format(expense.amount),
        paid: money.format(expense.paid || 0),
        due: money.format(expense.due)
      }, { size: 21 });
      y += ROW;
    });

    // Total line
    if (y + 60 > bottom) newPage(false);
    ctx.fillStyle = COLORS.head;
    ctx.fillRect(M, y, W - 2 * M, 60);
    text(ctx, `รวมยอดค้างชำระ (${data.unpaid.length} รายการ)`, W - M - 170, y + 30, { size: 23, weight: 700, color: COLORS.navy, align: "right" });
    text(ctx, money.format(data.outstanding), W - M - 12, y + 30, { size: 25, weight: 700, color: COLORS.red, align: "right" });
    y += 60;
    strokeRect(ctx, M, y - 60, W - 2 * M, 60);

    // Payment block
    if (y + 340 > bottom) newPage(false, false);
    y += 40;
    roundRect(ctx, M, y, W - 2 * M, 290, 18, COLORS.soft, COLORS.line);
    if (qrImage) {
      ctx.drawImage(qrImage, M + 20, y + 15, 260, 260);
      text(ctx, "ชำระผ่านพร้อมเพย์", M + 310, y + 70, { size: 30, weight: 700, color: COLORS.navy });
      text(ctx, `${data.payee.name || "พร้อมเพย์ของคาเฟ่"} · ${maskPromptPayId(data.payee.promptPayId)}`, M + 310, y + 125, { size: 24, color: COLORS.navy, maxWidth: W - 2 * M - 330 });
      text(ctx, `สแกน QR นี้ในแอปธนาคาร ยอด ${money.format(data.outstanding)} จะขึ้นให้เอง`, M + 310, y + 175, { size: 21, color: COLORS.muted, maxWidth: W - 2 * M - 330 });
    } else {
      text(ctx, data.outstanding > 0 ? "ยังไม่ได้ตั้งค่าพร้อมเพย์ของคาเฟ่" : "ไม่มียอดค้างชำระ", W / 2, y + 145, { size: 28, weight: 700, color: COLORS.navy, align: "center" });
    }
    y += 290;
    const note = `ออกจากระบบติดตามค่าใช้จ่ายของโอม ข้อมูล ณ วันที่ ${longDate(data.issueDate)}${data.credit > 0 ? ` · มีเครดิตคงเหลือ ${money.format(data.credit)}` : ""}`;
    text(ctx, note, M, y + 40, { size: 19, color: COLORS.muted, maxWidth: W - 2 * M });

    pages.forEach((canvas, index) => {
      text(canvas.getContext("2d"), `ใบแจ้งหนี้ ${data.number} · หน้า ${index + 1} / ${pages.length}`, W / 2, H - M + 30, { size: 18, color: COLORS.muted, align: "center" });
    });
    return pages;
  }

  function drawHeader(ctx, data) {
    text(ctx, "ใบแจ้งหนี้", M, M + 40, { size: 64, weight: 700, color: COLORS.navy });
    text(ctx, "ค่าใช้จ่ายของโอม", M, M + 100, { size: 26, color: COLORS.muted });
    text(ctx, `เลขที่ ${data.number}`, W - M, M + 30, { size: 24, weight: 600, color: COLORS.navy, align: "right" });
    text(ctx, `วันที่ออก ${longDate(data.issueDate)}`, W - M, M + 70, { size: 24, weight: 600, color: COLORS.navy, align: "right" });
    ctx.fillStyle = COLORS.navy;
    ctx.fillRect(M, M + 135, W - 2 * M, 4);
    ctx.fillRect(M, M + 143, W - 2 * M, 1.5);

    let y = M + 175;
    const half = (W - 2 * M - 30) / 2;
    [["ผู้แจ้งหนี้", "โอม"], ["ผู้ชำระ", "หม่าม๊า"]].forEach(([label, value], index) => {
      const x = M + index * (half + 30);
      roundRect(ctx, x, y, half, 100, 16, COLORS.soft, COLORS.line);
      text(ctx, label, x + 20, y + 30, { size: 21, color: COLORS.muted });
      text(ctx, value, x + 20, y + 68, { size: 30, weight: 700, color: COLORS.navy });
    });

    y += 130;
    const third = (W - 2 * M - 40) / 3;
    [["ค่าใช้จ่ายทั้งหมด", data.total, false], ["ชำระแล้ว", data.paid, false], ["ยอดที่ต้องชำระ", data.outstanding, true]].forEach(([label, amount, due], index) => {
      const x = M + index * (third + 20);
      roundRect(ctx, x, y, third, 120, 16, due ? COLORS.redSoft : COLORS.soft, due ? "#e8b4ae" : COLORS.line);
      text(ctx, label, x + 20, y + 34, { size: 21, color: due ? COLORS.red : COLORS.muted, weight: due ? 700 : 400 });
      text(ctx, money.format(amount), x + 20, y + 82, { size: 36, weight: 700, color: due ? COLORS.red : COLORS.navy, maxWidth: third - 40 });
    });
    return y + 160;
  }

  function drawContinuedHeader(ctx, data) {
    text(ctx, "ใบแจ้งหนี้ (ต่อ)", M, M + 30, { size: 36, weight: 700, color: COLORS.navy });
    text(ctx, `เลขที่ ${data.number}`, W - M, M + 30, { size: 22, color: COLORS.muted, align: "right" });
    return M + 80;
  }

  function drawTableHead(ctx, y) {
    ctx.fillStyle = COLORS.head;
    ctx.fillRect(M, y, W - 2 * M, 52);
    drawRow(ctx, y, Object.fromEntries(COLS.map((col) => [col.key, col.label])), { size: 21, weight: 700, height: 52 });
    return y + 52;
  }

  function drawRow(ctx, y, values, { size, weight = 400, height = ROW }) {
    let x = M;
    for (const col of COLS) {
      const pad = 12;
      const anchor = col.align === "right" ? x + col.width - pad : col.align === "center" ? x + col.width / 2 : x + pad;
      text(ctx, values[col.key] || "", anchor, y + height / 2, { size, weight, color: COLORS.navy, align: col.align || "left", maxWidth: col.width - pad * 2 });
      x += col.width;
    }
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(M, y + height);
    ctx.lineTo(W - M, y + height);
    ctx.stroke();
  }

  function text(ctx, value, x, y, { size = 22, weight = 400, color = COLORS.navy, align = "left", maxWidth } = {}) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    let shown = String(value);
    if (maxWidth && ctx.measureText(shown).width > maxWidth) {
      while (shown.length > 1 && ctx.measureText(`${shown}…`).width > maxWidth) shown = shown.slice(0, -1);
      shown = `${shown}…`;
    }
    ctx.fillText(shown, x, y);
  }

  function roundRect(ctx, x, y, width, height, radius, fill, stroke) {
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, width, height, radius) : ctx.rect(x, y, width, height);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  function strokeRect(ctx, x, y, width, height) {
    ctx.strokeStyle = COLORS.line;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, width, height);
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("โหลดรูป QR ไม่ได้"));
      image.src = src;
    });
  }

  // Minimal PDF 1.4: each page is one full-page JPEG on an A4 MediaBox.
  function buildPdf(pages) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let length = 0;
    const push = (part) => {
      const bytes = typeof part === "string" ? encoder.encode(part) : part;
      chunks.push(bytes);
      length += bytes.length;
    };
    const object = (id, ...parts) => {
      offsets[id] = length;
      push(`${id} 0 obj\n`);
      parts.forEach(push);
      push("\nendobj\n");
    };

    push("%PDF-1.4\n");
    push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
    const pageIds = pages.map((_, index) => 3 + index * 3);
    object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    object(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`);
    const A4 = "0 0 595.28 841.89";
    pages.forEach((page, index) => {
      const pageId = 3 + index * 3;
      const imageId = pageId + 1;
      const contentId = pageId + 2;
      object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [${A4}] /Resources << /XObject << /Im${index} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
      object(imageId,
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.length} >>\nstream\n`,
        page.bytes,
        "\nendstream");
      const draw = `q 595.28 0 0 841.89 0 0 cm /Im${index} Do Q`;
      object(contentId, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    });

    const count = 3 + pages.length * 3;
    const xref = length;
    push(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let id = 1; id < count; id += 1) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
    push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

    const out = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
})();
